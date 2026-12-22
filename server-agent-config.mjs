import fs from 'node:fs/promises';
import {createReadStream} from 'node:fs';
import {createHash} from 'node:crypto';
import path from 'node:path';
import {atomicWrite, readSystemSettings, resolveSettingsFilePath} from './server-blender.mjs';
import {aiKeys,getProviderSecret} from './server-ai-keys.mjs';

const specs = [
  ['antigravity','Antigravity CLI','agy','antigravity'], ['claude','Claude Code','claude'],
  ['codex','Codex CLI','codex'], ['gemini','Gemini CLI','gemini'],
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
  config.routes = routes;
  config.images = images;
  config.activeCli = routes.master.id;
}

export async function imageRoutes() { return (await read()).images ?? null; }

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
      if (providerId) {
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
  const secret = await credentials(id,profile.providerId,bin,profile.pin || '');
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

export function agentInvocation({id,model,args}, prompt) {
  const modelArgs = model ? ['--model',model] : [];
  switch (id) {
    case 'codex': return {args:['exec','--skip-git-repo-check','--sandbox','workspace-write',...modelArgs,'-'],stdin:prompt};
    case 'claude': return {args:['-p','--output-format','text',...modelArgs],stdin:prompt};
    case 'gemini': case 'qwen': case 'cursor': case 'copilot': return {args:[...modelArgs,'-p',prompt]};
    case 'opencode': return {args:['run',...modelArgs,prompt]};
    case 'custom': return {args:args.map(a=>a.replace(/\{(prompt|model)\}/g,(_,k)=>k==='prompt'?prompt:model)),
      stdin:args.some(a=>a.includes('{prompt}')) ? '' : prompt};
    default: fail('Unknown CLI protocol');
  }
}
