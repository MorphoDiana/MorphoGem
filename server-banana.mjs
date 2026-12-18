// BananaWebMCP is a local stdio server. No API key, browser profile access or global MCP configuration.
import fs from 'node:fs/promises';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {execFile, spawn} from 'node:child_process';
import {createInterface} from 'node:readline';
import {once} from 'node:events';

const exeName = 'BananaWebMCP.exe';
const drive = path.parse(fileURLToPath(import.meta.url)).root;
const defaultPath = path.join(drive, 'BananaWebMCP', 'dist', exeName);
const keys = ['imageProvider', 'bananaPath', 'bananaResolution', 'bananaMaxCredits'];

export function imageSettings(raw = {}) {
  return {
    imageProvider: raw.imageProvider ?? 'agy',
    bananaPath: raw.bananaPath || defaultPath,
    bananaResolution: raw.bananaResolution ?? '1K',
    bananaMaxCredits: raw.bananaMaxCredits ?? 0,
  };
}

export async function bananaExecutable(input) {
  const value = String(input || defaultPath).trim().replace(/^"|"$/g, '');
  if (!path.isAbsolute(value) || /^[\\/]{2}/.test(value)) throw Error('请选择本机 BananaWebMCP.exe 或 dist 文件夹 / Select a local BananaWebMCP executable or directory');
  const candidate = (await fs.stat(value).catch(() => null))?.isDirectory() ? path.join(value, exeName) : value;
  const exe = await fs.realpath(candidate).catch(() => null);
  if (!exe || path.basename(exe).toLowerCase() !== exeName.toLowerCase() || /^[\\/]{2}/.test(exe) || !(await fs.stat(exe)).isFile()) {
    throw Error('未找到 BananaWebMCP.exe / BananaWebMCP.exe not found');
  }
  return exe;
}

export async function imageSettingsPatch(body, current) {
  if (!keys.some(key => Object.hasOwn(body, key))) return {};
  const settings = imageSettings({...current, ...body});
  if (!['agy','banana','agy-flow','codexcli'].includes(settings.imageProvider) || !['1K','2K'].includes(settings.bananaResolution) ||
      !Number.isInteger(settings.bananaMaxCredits) || settings.bananaMaxCredits < 0 || settings.bananaMaxCredits > 100 ||
      typeof settings.bananaPath !== 'string') throw Error('生图配置无效 / Invalid image generation settings');
  if (['banana','agy-flow'].includes(settings.imageProvider)) settings.bananaPath = await bananaExecutable(settings.bananaPath);
  return settings;
}

// A single outstanding request per pipe. Never retry a possibly billed tools/call.
export async function withBanana(exe, action, {signal, launch = spawn} = {}) {
  signal?.throwIfAborted();
  const child = launch(exe, ['serve'], {shell:false, windowsHide:true, cwd:path.dirname(exe), stdio:['pipe','pipe','pipe']});
  const lines = createInterface({input:child.stdout, crlfDelay:Infinity});
  let id = 0, pending, failure, stderr = '';
  const ended = once(child,'close').catch(() => {});
  const fail = err => {
    failure ??= err;
    pending?.reject(failure);
  };
  const abort = () => fail(signal.reason || Error('Stopped'));
  signal?.addEventListener('abort', abort, {once:true});
  child.on('error',fail);
  child.stdin.on('error',fail);
  child.stderr.setEncoding('utf8');
  child.stderr.on('data', text => { stderr = (stderr + text).slice(-500); });
  lines.on('close', () => fail(Error(`BananaWebMCP disconnected / 服务已断开 ${stderr}`)));
  const send = message => child.stdin.write(JSON.stringify({jsonrpc:'2.0', ...message}) + '\n');
  lines.on('line', line => {
    if (!line.trim()) return;
    try {
      const msg = JSON.parse(line);
      if (msg.method) {
        if (msg.id != null) send({id:msg.id, ...(msg.method === 'ping' ? {result:{}} : {error:{code:-32601,message:'Unsupported method'}})});
        return;
      }
      if (!pending || msg.id !== id || msg.jsonrpc !== '2.0') throw Error('Invalid BananaWebMCP response');
      if (msg.error) throw Error(msg.error.message || 'BananaWebMCP RPC error');
      pending.resolve(msg.result);
    } catch (err) { fail(err); }
  });
  async function call(method, params, timeout = 30000) {
    if (failure) throw failure;
    if (pending) throw Error('BananaWebMCP busy');
    const timer = setTimeout(() => fail(Error(`BananaWebMCP ${method} timeout / 等待超时，请先检查 Flow 任务`)), timeout);
    try {
      return await new Promise((resolve,reject) => {
        pending = {resolve,reject};
        send({id:++id,method,params});
      });
    } finally { clearTimeout(timer); pending = null; }
  }
  async function tool(name, args = {}) {
    const r = await call('tools/call', {name,arguments:args}, name === 'generate_image' ? 900000 : 30000);
    const text = r?.content?.find(c => c.type === 'text')?.text;
    if (r?.isError) throw Error(`BananaWebMCP: ${String(text || name).slice(0,1000)}`);
    const result = r?.structuredContent ?? JSON.parse(text || 'null');
    if (!result || typeof result !== 'object') throw Error(`Invalid ${name} response`);
    return result;
  }
  try {
    const init = await call('initialize', {protocolVersion:'2025-06-18', capabilities:{}, clientInfo:{name:'MorphoGem',version:'1.0'}});
    if (!init?.capabilities?.tools) throw Error('BananaWebMCP: tools unavailable');
    send({method:'notifications/initialized'});
    const {tools} = await call('tools/list', {});
    const schema = tools?.find(t => t.name === 'generate_image')?.inputSchema?.properties;
    if (!tools?.some(t => t.name === 'status') || !['reference_images','aspect_ratio','max_credits','provider','resolution'].every(k => schema?.[k])) {
      throw Error('请更新 BananaWebMCP 至支持参考图的版本 / Update BananaWebMCP for reference image support');
    }
    const status = await tool('status');
    return await action({status, generate: args => tool('generate_image', args)});
  } finally {
    signal?.removeEventListener('abort',abort);
    child.stdin.end();
    // PyInstaller one-file starts a second process. On cancellation, closing only
    // the bootstrapper can leave its browser automation active. Scope cleanup to
    // this invocation; never terminate Chrome/Edge by name.
    const timer = setTimeout(() => {
      if (child.exitCode !== null || !child.pid) return;
      if (process.platform === 'win32') {
        execFile('taskkill.exe', ['/PID',String(child.pid),'/T','/F'], {windowsHide:true,timeout:5000}, err => {
          if (err && child.exitCode === null) child.kill();
        });
      } else child.kill();
    }, signal?.aborted ? 50 : 2500);
    try { await ended; } finally { clearTimeout(timer); lines.close(); }
  }
}

export async function probeBanana(input) {
  const bananaPath = await bananaExecutable(input);
  return withBanana(bananaPath, async ({status}) => ({ok:true,bananaPath,profileExists:status.profile_created === true}));
}
