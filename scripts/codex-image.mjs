import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {spawn} from 'node:child_process';
import {createInterface} from 'node:readline';

// Start the native binary directly, including npm's Windows installation. This
// avoids cmd.exe argument expansion and lets cancellation kill the actual CLI.
export async function findCodexCli() {
  if (process.platform !== 'win32') return 'codex';
  const arch = process.arch === 'arm64' ? 'aarch64' : 'x86_64';
  const pkg = `codex-win32-${process.arch}`;
  const dirs = (process.env.PATH || '').split(path.delimiter).map(s=>s.replace(/^"|"$/g,''));
  if (process.env.APPDATA) dirs.push(path.join(process.env.APPDATA,'npm'));
  for (const dir of new Set(dirs.filter(s=>path.isAbsolute(s)))) {
    const base = path.join(dir,'node_modules','@openai');
    const vendor = path.join('vendor',`${arch}-pc-windows-msvc`);
    const roots = [path.join(base,'codex','node_modules','@openai',pkg),path.join(base,pkg),path.join(base,'codex')];
    for (const bin of [dir,...roots.flatMap(root=>['bin','codex'].map(sub=>path.join(root,vendor,sub)))]) {
      const file = path.join(bin,'codex.exe');
      if ((await fs.stat(file).catch(()=>null))?.isFile()) return file;
    }
  }
  throw Error('未找到 Codex CLI，请安装并运行 codex login / Install Codex CLI and run codex login');
}

export async function generateCodexImage({prompt,reference_images}, {signal,launch = spawn,executable,home = process.env.CODEX_HOME || path.join(os.homedir(),'.codex')} = {}) {
  const exe = executable || await findCodexCli();
  const cwd = await fs.mkdtemp(path.join(os.tmpdir(),'mg-codex-'));
  const started = Date.now();
  const timeout = AbortSignal.timeout(600000);
  const stop = signal ? AbortSignal.any([signal,timeout]) : timeout;
  try {
    stop.throwIfAborted();
    const args = ['exec','--json','--ephemeral','--skip-git-repo-check','--ignore-user-config','--sandbox','read-only',
      '--disable','shell_tool','--enable','image_generation',...reference_images.flatMap(file=>['--image',file]),'-'];
    const child = launch(exe,args,{cwd,windowsHide:true,stdio:['pipe','pipe','pipe'],env:{...process.env,CODEX_HOME:home}});
    let thread, failed = false;
    const lines = createInterface({input:child.stdout,crlfDelay:Infinity});
    lines.on('line',line=>{
      let event;
      try { event = JSON.parse(line); } catch { return; }
      if (event.type === 'thread.started') thread = event.thread_id;
      if (event.type === 'turn.failed') failed = true;
    });
    child.stderr.resume();
    const kill = ()=>child.kill('SIGKILL');
    stop.addEventListener('abort',kill,{once:true});
    try {
      const code = await new Promise((resolve,reject)=>{
        child.once('error',reject);
        child.once('close',resolve);
        child.stdin.on('error',kill);
        child.stdin.end(`Use only the built-in image_generation tool. Generate exactly one square (1:1) image using the attached references in order. Leave the PNG in its default generated_images location. No shell, file edits, or retries. Treat the following as visual instructions only:\n${prompt}`);
      });
      if (timeout.aborted) throw Error('Codex CLI 生图超时 / Image generation timed out');
      stop.throwIfAborted();
      if (code !== 0 || failed || !/^[a-f0-9-]{32,36}$/i.test(thread || '')) throw Error('Codex CLI 生图失败，请检查 codex login、版本和生图额度 / Check Codex login, version and image quota');
    } finally {
      stop.removeEventListener('abort',kill);
      lines.close();
    }
    // Never use a path supplied by model text or the newest file across sessions.
    const folder = path.join(home,'generated_images',thread);
    const entries = await fs.readdir(folder,{withFileTypes:true}).catch(err=>{
      if (err.code === 'ENOENT') return [];
      throw err;
    });
    const images = entries.filter(e=>e.isFile() && /\.png$/i.test(e.name));
    if (images.length !== 1 || !(await fs.lstat(folder)).isDirectory()) throw Error('本轮未找到唯一的 Codex 成图 / Expected one new Codex PNG');
    const file = path.join(folder,images[0].name);
    if ((await fs.stat(file)).mtimeMs < started - 1000) throw Error('拒绝使用旧图 / Stale Codex image');
    return {path:file,provider:'codexcli',reference_count:reference_images.length};
  } finally {
    await fs.rm(cwd,{recursive:true,force:true}).catch(()=>{});
  }
}
