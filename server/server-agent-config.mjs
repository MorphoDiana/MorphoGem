import fs from 'node:fs/promises';
import {createReadStream} from 'node:fs';
import {digest,guard,MASTER_ACTIONS,matchesDefinition} from '../scripts/master-schema.mjs';
import {createHash} from 'node:crypto';
import path from 'node:path';
import os from 'node:os';
import {atomicWrite, readSystemSettings, resolveSettingsFilePath} from './server-blender.mjs';
import {aiKeys,getProviderSecret,importChannels} from './server-ai-keys.mjs';

const specs = [
  ['antigravity','Antigravity CLI','agy','antigravity'], ['claude','Claude Code','claude'],
  ['dsh','DSH','dsh'], ['codex','Codex CLI','codex'], ['gemini','Gemini CLI','gemini'],
  ['cursor','Cursor Agent','cursor-agent','agent'], ['opencode','OpenCode','opencode'],
  ['qwen','Qwen Code','qwen'], ['copilot','GitHub Copilot','copilot'], ['custom','Custom CLI'],
];
const binding = {
  antigravity:['gemini','generativelanguage.googleapis.com','GEMINI_API_KEY'],
  gemini:['gemini','generativelanguage.googleapis.com','GEMINI_API_KEY'],
  claude:['anthropic','api.anthropic.com','ANTHROPIC_API_KEY'],
  codex:['openai','api.openai.com','OPENAI_API_KEY'],
};
const configFile = () => path.join(path.dirname(resolveSettingsFilePath()),'agent-cli.json');
const fail = msg => { throw Object.assign(Error(msg),{statusCode:400}); };
const badPath = () => fail('请选择可执行文件或 Node 脚本 / Select an executable or Node script');
const win = process.platform === 'win32';

// Never feed a prompt or a custom argument through cmd.exe. Resolve npm shims
// to their JavaScript entry point, not to an arbitrary command from the shim.
async function executable(file) {
  if (!file || !path.isAbsolute(file) || /[\x00-\x1f]/.test(file) || (win && /^(?:\\\\|\/\/)/.test(file))) return '';
  try {
    if (!(await fs.stat(file)).isFile()) return '';
    if (win && /\.cmd$/i.test(file)) {
      const text = await fs.readFile(file, 'utf8');
      const rel = text.match(/%(?:~dp0|dp0%)[\\/]?(node_modules[\\/][^"\r\n%]+?\.[cm]?js)"/i)?.[1];
      if (!rel || rel.split(/[\\/]/).includes('..')) return '';
      return executable(path.resolve(path.dirname(file),rel));
    }
    if (win && !/\.(?:exe|[cm]?js)$/i.test(file)) return '';
    if (!win && !/\.[cm]?js$/i.test(file)) await fs.access(file,fs.constants.X_OK);
    return path.resolve(file);
  } catch { return ''; }
}

async function detect(names) {
  if (!names.length) return '';
  const dirs = (process.env.PATH || '').split(path.delimiter).map(x=>x.replace(/^"|"$/g,'')).filter(path.isAbsolute);
  for (const dir of new Set(dirs)) {
    for (const name of names) {
      for (const ext of win ? ['.exe','.cmd'] : ['']) {
        const found = await executable(path.join(dir,name+ext));
        if (found) return found;
      }
    }
  }
  return '';
}

async function locate(id,file,names,findAgy) {
  if (file) return executable(file);
  if (id==='antigravity') {
    const bin = await executable(await findAgy());
    if (bin) return bin;
  }
  return detect(names);
}

async function read() {
  try { return JSON.parse(await fs.readFile(configFile(),'utf8')); }
  catch (e) {
    if (e.code !== 'ENOENT') fail('无法读取 CLI 配置 / Invalid CLI settings');
    return {activeCli:'antigravity',profiles:{}};
  }
}

async function credentials(id,providerId,bin,expectedPin) {
  if (!providerId) return null;
  const detected = await detect(specs.find(([key])=>key===id).slice(2));
  if (!detected || (bin && path.relative(detected,bin))) {
    fail('密钥仅可绑定 PATH 自动检测的 CLI / Key binding requires the detected CLI');
  }
  const spec = binding[id];
  if (!spec) fail('该 CLI 不支持绑定密钥 / Unsupported CLI key binding');
  const resolved = await fs.realpath(detected);
  const digest = createHash('sha256').update(resolved).update('\0');
  for await (const chunk of createReadStream(resolved)) digest.update(chunk);
  const pin = digest.digest('hex');
  if (expectedPin !== undefined && pin !== expectedPin) {
    fail('CLI 路径或程序已变更，请检查后重新保存绑定 / CLI changed. Verify the executable and re-save the binding.');
  }
  const channel = await getProviderSecret(providerId);
  let url;
  try { url = new URL(channel?.baseUrl); } catch { /* rejected below */ }
  if (!channel?.enabled || !channel.apiKey || channel.capability !== 'dialogue' || channel.protocol !== spec[0] ||
      url?.origin !== `https://${spec[1]}` || url.username || url.password || url.search || url.hash ||
      !(['/', '/v1', ...(spec[0] === 'gemini' ? ['/v1beta'] : [])].includes(url.pathname))) {
    fail('请选择已启用、已配置密钥的官方对话渠道 / Choose an enabled official dialogue channel with a key');
  }
  return {name:spec[2],value:channel.apiKey,pin};
}

function checkModel(model) {
  if (typeof model !== 'string' || model.length > 200 || /[\x00-\x1f]/.test(model) || model.trim().startsWith('-')) fail('Invalid model');
  return model.trim();
}

async function saveRoutes(config,body,findAgy) {
  const routes = {};
  for (const role of ['master','worker']) {
    const {id,model = ''} = body[role] || {};
    if (role === 'worker' && !body.worker) continue;
    await resolveAgent(config,id,findAgy);
    routes[role] = {id,model:checkModel(model)};
  }
  const images = body.images ?? null;
  if (images !== null) {
    if (!Array.isArray(images) || !images.length || images.length > 32 || new Set(images).size !== images.length) fail('Invalid image order');
    const {providers} = await aiKeys('list');
    for (const key of images) {
      if (['cli:antigravity','cli:codex'].includes(key)) await resolveAgent(config,key.slice(4),findAgy);
      else if (!providers.some(p=>key===`api:${p.id}` && p.capability==='image' && p.configured && p.enabled && p.model && ['gemini_image','openai_image'].includes(p.protocol))) fail('生图渠道不可用 / Image channel unavailable');
    }
  }
  if(config.track) {
    for(const role of ['master','worker']) if(config.track[role+'Route']?.track==='cli')
      config.track[role+'Route']=routes[role]?{track:'cli',...routes[role]}:null;
  }
  config.routes = routes;
  config.images = images;
  config.activeCli = routes.master.id;
}

export async function imageRoutes() { return (await read()).images ?? null; }

// Only expose the preferred image model, never the endpoint or credentials.
// The production preflight still verifies availability before dispatch.
export function imageRouteSummary(images, providers) {
  const apis = new Map(providers.filter(p => p.enabled && p.configured && p.model?.trim() &&
    p.capability === 'image' && p.baseUrl?.startsWith('https://') &&
    ['openai_image','gemini_image'].includes(p.protocol)).map(p => ['api:' + p.id,p.model.trim()]));
  const routes = Array.isArray(images) && images.length ? images : [...apis.keys()].slice(0, 1);
  const available=routes.filter(r=>apis.has(r) || ['cli:antigravity','cli:codex'].includes(r));
  const first=available[0]?.slice(0,3) ?? null;
  return {first,hasApi:available.some(r=>apis.has(r)),hasCli:available.some(r=>r.startsWith('cli:')),
    ...(first==='api' && {model:apis.get(available[0])})};
}

export async function agyProfilePath() {
  const file = (await read()).profiles.antigravity?.path;
  return file ? await executable(file) : null;
}

let writing = Promise.resolve();
export async function cliConfig(action, body, findAgy) {
  if (action === 'cli-models') {
    const {discoverModels} = await import('./server-cli-models.mjs');
    return {models:await discoverModels(await profileAgent(body.id,findAgy))};
  }
  if (action === 'cli-save' || action === 'cli-routes') {
    const save = writing.then(async () => {
      const config = await read();
      if (action === 'cli-routes') {
        await saveRoutes(config,body,findAgy);
        return atomicWrite(configFile(),JSON.stringify(config,null,2));
      }
      const {id, args = [], providerId = '', model = ''} = body;
      if (!specs.some(([key]) => id === key)) fail('Unknown CLI');
      const file = String(body.path || '').trim().replace(/^"|"$/g,'');
      if ((file || id === 'custom') && !(await executable(file))) badPath();
      checkModel(model);
      if (!Array.isArray(args) || args.length > 64 || args.some(a=>typeof a !== 'string' || a.length > 2048 || a.includes('\0')) ||
          (args.length && id !== 'custom')) fail('Invalid CLI arguments');
      if (typeof providerId !== 'string' || providerId.length > 64) fail('Invalid provider');
      let pin;
      if (providerId && !config.track) {
        const bin = await locate(id,file,specs.find(([key])=>key===id).slice(2),findAgy);
        pin = (await credentials(id,providerId,bin)).pin;
      }
      if (!config.routes && body.activate !== false) config.activeCli = id;
      config.profiles[id] = {path:file,model:model.trim(),args,providerId,pin};
      await atomicWrite(configFile(),JSON.stringify(config,null,2));
    });
    writing = save.catch(()=>{});
    await save;
  }
  const config = await read();
  const clis = await Promise.all(specs.map(async ([id,label,...names])=>{
    const entry = config.profiles[id] || {};
    const detectedPath = await locate(id,entry.path,names,findAgy);
    return {id,label,detectedPath,path:entry.path || '',model:entry.model || '',args:entry.args || [],providerId:entry.providerId || ''};
  }));
  const result = {activeCli:config.activeCli,clis,routes:config.routes ?? null,images:config.images ?? null};
  if (!config.routes && config.activeCli==='antigravity' && !config.profiles.antigravity?.model) {
    const old = await readSystemSettings();
    const master = old.agyMasterModel || old.agyModel || '';
    const worker = old.agyWorkerModel || old.agyModel || '';
    result.suggested = {master:{id:'antigravity',model:master},worker:worker===master ? null : {id:'antigravity',model:worker}};
  }
  // Editors and the status pill need profiles before the executable scans finish.
  // A summary contains no capability decisions and cannot authorize a run.
  if (body.summary === true) return result;
  const cliRoutes=savedCliRoutes(config);
  const binaries = new Map();
  result.capabilities={};
  for (const entry of clis) {
    const details=result.capabilities[entry.id]=entry.capabilities={};
    entry.roleStatus={};
    for (const role of roleNames) {
      const selected=role==='builder'?'worker':'master';
      const route=cliRoutes[selected];
      const model=route?.id===entry.id?route.model:entry.model;
      let row={status:'disabled',model,reason:'Unsupported controlled CLI'};
      if (controlledClients.includes(entry.id)) {
        const agent=await resolvedSubscription(config,{id:entry.id,role,model},entry.detectedPath);
        const {status,reason,evidence}=await inspectCapability(agent,role,{},binaries);
        row={status,model:agent.model,reason:reason??'',...(evidence && {evidence})};
      }
      details[role]=row;
      entry.roleStatus[role]=row.status;
    }
  }
  return result;
}

export async function profileAgent(id,findAgy,legacyBin='') {
  const config = await read();
  // Only unconfigured legacy callers can supply a binary. Never send a saved key to an environment override.
  if (legacyBin && !config.routes && !config.profiles[id]) {
    const bin = await executable(legacyBin);
    if (!bin) badPath();
    return {id,bin};
  }
  return resolveAgent(config,id,findAgy);
}

// Old CLI profiles were Blender-only. Node projects opt in on the first routing save.
export async function activeAgent(findAgy,role='master',blender=true) {
  const config = await read();
  if (!config.routes && !blender) return null;
  const route = config.routes?.[role] || config.routes?.master;
  return resolveAgent(config,route?.id || config.activeCli,findAgy,route?.model);
}

async function resolveAgent(config,id,findAgy,override) {
  const spec = specs.find(([key])=>key===id);
  if (!spec) fail('Unknown CLI');
  const profile = config.profiles[id] || {};
  const bin = await locate(id,profile.path,spec.slice(2),findAgy);
  if (!bin) fail(`${spec[1]} 未找到，请检查 CLI 配置 / CLI not found`);
  // Pre-track profiles retain their explicit, pinned legacy binding. New
  // subscription routes use their native login only.
  const secret = config.track ? null : await credentials(id,profile.providerId,bin,profile.pin || '');
  const model = override || profile.model || '';
  return {id,bin,model,args:profile.args || [],secret,configuredImages:!!config.images,
    identity:JSON.stringify([id,bin,model,profile.providerId])};
}

export function agentEnvironment(agent, parent) {
  const env = {...parent};
  // Key vault entries are never copied into the server's own environment.
  for (const k of Object.keys(env)) {
    if (/^(?:OPENAI|GOOGLE|GEMINI|ANTHROPIC|TRIPO|MESHY|QWEN|DASHSCOPE)_(?:API_KEY|AUTH_TOKEN|BASE_URL|API_BASE|API_BASE_URL)$/i.test(k)) delete env[k];
  }
  if (agent.secret) env[agent.secret.name] = agent.secret.value;
  return env;
}

// Keep the configured entry point (and its capability/key pin). The Windows
// npm wrapper spawns codex.exe itself, so hiding only the Node process is
// insufficient. Scope the preload to that process, never to NODE_OPTIONS.
export function agentCommand({id,bin},args,env) {
  if (!/\.[cm]?js$/i.test(bin)) return {command:bin,args};
  if (process.versions.electron) env.ELECTRON_RUN_AS_NODE='1';
  const preload=win && id==='codex' ?
    ['--import',new URL('../scripts/codex-windows-hide.mjs',import.meta.url).href] : [];
  return {command:process.execPath,args:[...preload,bin,...args]};
}

export function agentInvocation({id,model,args}, prompt) {
  const modelArgs = model ? ['--model',model] : [];
  switch (id) {
    case 'codex': return {args:['exec','--skip-git-repo-check','--sandbox','workspace-write',...modelArgs,'-'],stdin:prompt};
    case 'claude': return {args:['-p','--output-format','text',...modelArgs],stdin:prompt};
    case 'gemini': case 'qwen': case 'cursor': case 'copilot': return {args:[...modelArgs,'-p',prompt]};
    case 'dsh': return {args:['--headless',...modelArgs],stdin:prompt};
    case 'opencode': return {args:['run',...modelArgs,prompt]};
    case 'custom': return {args:args.map(a=>a.replace(/\{(prompt|model)\}/g,(_,k)=>k==='prompt'?prompt:model)),
      stdin:args.some(a=>a.includes('{prompt}')) ? '' : prompt};
    default: fail('Unknown CLI protocol');
  }
}

function publicRoute(r,providers) {
  if(r===null) return null;
  if(!r || !['cli','api'].includes(r.track) || typeof r.id!=='string' ||
    Object.keys(r).some(k=>!['track','id','model'].includes(k))) fail('Invalid route');
  if(r.track==='cli'?!specs.some(([id])=>id===r.id)&&r.id!=='dsh':
    !providers.some(p=>p.id===r.id && ['dialogue','multimodal'].includes(p.capability))) fail('Invalid route');
  return {track:r.track,id:r.id,...(r.model!==undefined && {model:checkModel(r.model)})};
}
function settings(old,body,providers) {
  const cfg={...old};
  for(const k of ['defaultTrack','masterRoute','workerRoute','confirmBeforeProduction','confirmEachStage','maxCostMicros','projectGroupId'])
    if(Object.hasOwn(body,k)) cfg[k]=body[k];
  if(!['api','cli'].includes(cfg.defaultTrack) || typeof cfg.confirmBeforeProduction!=='boolean' ||
    cfg.confirmEachStage!==undefined && typeof cfg.confirmEachStage!=='boolean' ||
    cfg.maxCostMicros!==null && !(Number.isSafeInteger(cfg.maxCostMicros)&&cfg.maxCostMicros>=0 && cfg.maxCostMicros<=1e12) ||
    cfg.projectGroupId!==null && (typeof cfg.projectGroupId!=='string'||!/^[\w-]{1,100}$/.test(cfg.projectGroupId)))
    fail('Invalid track settings');
  cfg.masterRoute=publicRoute(cfg.masterRoute,providers);
  cfg.workerRoute=publicRoute(cfg.workerRoute,providers);
  return cfg;
}
function defaultsFor(config,activeLlm) {
  return config.track??{defaultTrack:config.routes||config.profiles[config.activeCli]||!activeLlm?'cli':'api',masterRoute:null,workerRoute:null,
    confirmBeforeProduction:false,maxCostMicros:null,projectGroupId:null};
}
function savedCliRoutes(config) {
  const route=key=>{
    const selected=config.track?.[key+'Route'];
    return selected?.track==='cli'?selected:config.routes?.[key];
  };
  const master=route('master')??{id:config.activeCli??'antigravity'};
  return {master,worker:route('worker')??master};
}

export async function resolveCliRoutes() {
  const config=await read(),{master,worker}=savedCliRoutes(config);
  const resolve=async (route,role)=>({...route,track:'cli',role,
    model:await clientModel(config,{...route,role})});
  return {master:await resolve(master,'scheduler'),worker:await resolve(worker,'builder')};
}

export async function resolveTracks() {
  const config=await read(),{activeLlm}=await aiKeys('list');
  const cfg=defaultsFor(config,activeLlm);
  const master=cfg.masterRoute??(cfg.defaultTrack==='api'?{track:'api',id:activeLlm}:
    {track:'cli',id:config.activeCli,...config.routes?.master});
  const worker=cfg.workerRoute??(master.track==='cli'&&config.routes?.worker?{track:'cli',...config.routes.worker}:master);
  // The old BOM checkbox defaulted to true. Only an explicit opt-in enables stage reviews.
  return {...cfg,confirmEachStage:cfg.confirmEachStage===true,explicit:!!config.track,
    legacyProfile:!config.track && !config.routes && !!config.profiles[config.activeCli],master,worker};
}
export async function trackConfig(body) {
  const group=body.action==='group-template';
  const execute=async()=>{
    const config=await read();
    const {providers,activeLlm}=await aiKeys('list');
    const old=defaultsFor(config,activeLlm);
    if(!group && body.op==='get') return {ok:true,...old,
      ...(body.imageSummary===true && {imageSummary:imageRouteSummary(config.images,providers)})};
    if(group && body.op==='export') {
      const rows=providers.filter(p=>!p.builtin || p.configured || p.enabled || [old.masterRoute?.id,old.workerRoute?.id].includes(p.id));
      const channels=rows.map(({id,name,capability,protocol,baseUrl,model})=>({id,name,capability,protocol,baseUrl,model}));
      const {maxCostMicros,...portable}=old;
      return {ok:true,template:{...portable,channels}};
    }
    let next;
    if(group && body.op==='import') {
      const t=body.template;
      if(!Array.isArray(t?.channels)||t.channels.length>128 || /"(?:apiKey|sealed|secret|authorization)"\s*:/i.test(JSON.stringify(t))) fail('Invalid template');
      const rows=t.channels.map(c=>({...c,id:c.id??c.name}));
      if(new Set(rows.map(c=>c.id)).size!==rows.length || rows.some(c=>typeof c.id!=='string' || !c.id ||
        !['name','capability','protocol','baseUrl','model'].every(k=>typeof c[k]==='string'))) fail('Invalid channels');
      // Sharing settings never imports spending authority.
      next=settings(old,{masterRoute:null,workerRoute:null,...t,maxCostMicros:null},rows);
      const ids=await importChannels(rows);
      for(const route of [next.masterRoute,next.workerRoute]) if(route?.track==='api') route.id=ids.get(route.id);
    } else if(!group && body.op==='save') next=settings(old,body,providers);
    else fail('Invalid operation');
    config.track=next;
    await atomicWrite(configFile(),JSON.stringify(config,null,2));
    return {ok:true,...next};
  };
  const result=writing.then(execute);
  writing=result.catch(()=>{});
  return result;
}

// Track B never resolves a provider, including when opening a pre-track profile.
export const controlledClients=['antigravity','codex','claude','gemini','dsh'];
async function defaultClientModel(id,worker) {
  if (id==='antigravity') {
    const settings=await readSystemSettings();
    return (worker?settings.agyWorkerModel:settings.agyMasterModel) || settings.agyModel || settings.agyMasterModel || '';
  }
  if (id==='codex') {
    const home=process.env.CODEX_HOME || path.join(os.homedir(),'.codex');
    const toml=await fs.readFile(path.join(home,'config.toml'),'utf8').catch(e=>{
      if (e.code!=='ENOENT') throw e;
      return '';
    });
    // Only the root model setting is relevant, never a profile or MCP table.
    return toml.split(/^\s*\[/m,1)[0].match(/^\s*model\s*=\s*(["'])([^"'\r\n]+)\1[ \t]*(?:#.*)?$/m)?.[2]??'';
  }
  return '';
}
async function clientModel(config,route) {
  const worker=route.role==='builder';
  const saved=config.routes?.[worker?'worker':'master']??config.routes?.master;
  return checkModel(route.model??'') || (saved?.id===route.id && checkModel(saved.model??'')) ||
    checkModel(config.profiles?.[route.id]?.model??'') || checkModel(await defaultClientModel(route.id,worker));
}
export async function subscriptionClient(route,findAgy=async()=>'') {
  guard(controlledClients.includes(route.id),'RUNTIME_INCOMPATIBLE');
  const config=await read(), profile=config.profiles?.[route.id]??{};
  const bin=await locate(route.id,profile.path,specs.find(([id])=>id===route.id).slice(2),findAgy);
  return resolvedSubscription(config,route,bin);
}
async function resolvedSubscription(config,route,bin) {
  const profile=config.profiles?.[route.id]??{};
  const model=await clientModel(config,route);
  // The resolved model and binary are separately pinned. Changing the API
  // spending cap or the active track does not change a CLI invocation.
  return {bin,id:route.id,model,
    configDigest:digest([profile.path??'',profile.model??'',profile.args??[]])};
}

export function subscriptionEnvironment(temp,parent=process.env) {
  const env={TEMP:temp,TMP:temp,TMPDIR:temp};
  for (const key of ['SYSTEMROOT','WINDIR','USERPROFILE','HOMEDRIVE','HOMEPATH','HOME','APPDATA','LOCALAPPDATA',
    'XDG_CONFIG_HOME','XDG_DATA_HOME','XDG_RUNTIME_DIR','LANG','LC_ALL','CODEX_HOME','CLAUDE_CONFIG_DIR']) {
    if (parent[key]) env[key]=parent[key];
  }
  env.PATH=[path.dirname(process.execPath),...(win?[path.join(env.SYSTEMROOT||'C:\\Windows','System32')]:['/usr/bin','/bin'])].join(path.delimiter);
  return env;
}

const roleNames=['scheduler','builder','audit','blind_audit'];
const blocked={
  antigravity:'agy: workspace, built-in commands and additional MCP servers not verified disabled',
  codex:'codex: read-only sandbox does not prove file reads and command tools unavailable',
  claude:'claude: hooks, instructions, plugins and tool denial not independently verified',
  gemini:'gemini: missing actual tool inventory and negative read/write/shell call evidence',
  dsh:'dsh: headless tool denial and private MCP protocol unverified'
};
const proofFields=['nativeLogin','emptySession','noMemory','noPlugins','noHooks','noInstructions','otherMcpOff',
  'readDenied','searchDenied','writeDenied','shellDenied','browserDenied','cancelledTree','usageBound','modelMatched'];
function failure(identity,evidence) {
  const {id,role}=identity;
  if (!identity.binary) return id+': executable not found';
  if (!identity.model) return id+': explicit model required';
  if (!evidence) return blocked[id];
  if (evidence.key!==identity.key) return 'different client or role';
  for (const k of proofFields) if (evidence[k]!==true) return id+': '+k+' not verified';
  const toolRole=['scheduler','builder'].includes(role);
  const required=role==='scheduler'?MASTER_ACTIONS.map(a=>'master_'+a):role==='builder'?
    ['worker_get_context','worker_generate_views','worker_run_clay_script','worker_repaint_meshes','worker_submit_assembly']:[];
  if (!Array.isArray(evidence.inventory) || digest([...evidence.inventory].sort())!==digest(required.sort()) ||
    (toolRole?evidence.privateRoundTrip!==true || evidence.concurrent!==true:evidence.zeroTools!==true))
    return id+': actual tool inventory or invocation mismatch';
  if (!matchesDefinition('uuid',evidence.probeId) || !['blocks','preview'].includes(evidence.vision) ||
    (evidence.vision==='blocks' && !['claude','antigravity','codex'].includes(id)) || !toolRole && evidence.vision!=='blocks' ||
    role==='blind_audit' && !evidence.singleBoard) return id+': no verified image channel';
  return '';
}

// Only host probes supply observations. Never accept a capability record
// from an HTTP body, assistant message, or imported profile.
export async function cliCapability(agent,role,options={}) {
  return inspectCapability(agent,role,options);
}
async function inspectCapability(agent,role,{directory=path.dirname(configFile()),probe},binaries) {
  guard(controlledClients.includes(agent.id) && roleNames.includes(role),'RUNTIME_INCOMPATIBLE');
  const {workerInvocation}=await import('../scripts/agent-worker-cli.mjs');
  const mcpBinding=['scheduler','builder'].includes(role)?{command:process.execPath,args:['<bridge>','--stdio']}:null;
  const template=workerInvocation({...agent,model:'MODEL'},'PROMPT',{role,mcpBinding});
  // Share a digest only across role rows of this one display response.
  // Probe and runtime callers always resolve and hash the executable afresh.
  let binary=binaries?.get(agent.bin) ?? null;
  if (agent.bin && !binary) {
    const file=await fs.realpath(agent.bin);
    // Binary identity also pins probes to the configured executable.
    const hash=createHash('sha256').update(file).update(process.versions.node);
    for await (const bytes of createReadStream(file)) hash.update(bytes);
    binary=hash.digest('hex');
    binaries?.set(agent.bin,binary);
  }
  const identity={id:agent.id,binary,version:agent.version??null,template:digest([6,template.args,template.stdin,template.systemSettings,template.agySettings]),
    configuration:agent.configDigest??digest({}),model:agent.model??'',role};
  identity.key=digest(identity);
  const file=path.join(directory,'cli-capabilities',identity.key+'.json');
  if (!probe) {
    try {
      const saved=JSON.parse(await fs.readFile(file,'utf8'));
      if (saved.key===identity.key && ['enabled','disabled'].includes(saved.status) &&
        (saved.status==='disabled' || !failure(identity,saved.evidence))) return saved;
    } catch (e) { if (e.code!=='ENOENT') throw e; }
    return {...identity,status:'untested'};
  }
  let evidence=null,probeFailure;
  if (binary && agent.model) {
    const observed=await Promise.resolve().then(()=>probe(Object.freeze({...identity}))).catch(e=>{
      if (['launch','timeout','handshake','scope','response','workspace','protocol','vision','usage','cancellation'].includes(e?.probePhase))
        probeFailure=agent.id+' - CLI probe failed ('+e.probePhase+')';
      return null;
    });
    if (observed) {
      const fields=[...proofFields,'privateRoundTrip','concurrent','zeroTools','singleBoard'];
      evidence={...Object.fromEntries(fields.map(k=>[k,observed[k]===true])),
        ...(Number.isSafeInteger(observed.clientCalls) && {clientCalls:observed.clientCalls}),
        key:observed.key===identity.key?identity.key:null,
        inventory:Array.isArray(observed.inventory)?observed.inventory.slice(0,32).map(k=>typeof k==='string' && /^\w{1,64}$/.test(k)?k:'invalid'):null,
        probeId:matchesDefinition('uuid',observed.probeId)?observed.probeId:null,
        vision:['blocks','preview'].includes(observed.vision)?observed.vision:'none'};
    }
  }
  const reason=probeFailure||failure(identity,evidence);
  const row={...identity,status:reason?'disabled':'enabled',reason,evidence};
  await fs.mkdir(path.dirname(file),{recursive:true,mode:0o700});
  const payload=JSON.stringify(row);
  // Concurrent role readers can temporarily hold the cache entry open on Windows.
  // Retry only an uncommitted cache rename. Never rerun the external probe.
  for (let attempt=0;;attempt++) {
    try { await atomicWrite(file,payload); break; }
    catch (e) {
      if (attempt>=3 || e.syscall!=='rename' || e.dest!==path.resolve(file) ||
          !['EBUSY','EACCES','EPERM'].includes(e.code) || e.cleanupErrors?.length) throw e;
      await new Promise(resolve=>setTimeout(resolve,25*2**attempt));
    }
  }
  return row;
}
