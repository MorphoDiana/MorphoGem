import {execFile, spawn} from 'node:child_process';
import path from 'node:path';
import {createInterface} from 'node:readline';
import {agentEnvironment} from './server-agent-config.mjs';

const win = process.platform === 'win32';
const maxModels = 2048;
const modelId = /^[a-z0-9][a-z0-9_.:+-]*(?:\/[a-z0-9][a-z0-9_.:+-]*)*$/i;

function stopTree(child, done) {
  if (!child.pid) return done();
  if (!win) {
    try { process.kill(-child.pid, 'SIGKILL'); } catch { child.kill('SIGKILL'); }
    return done();
  }
  if (child.exitCode !== null || child.signalCode !== null) return done();
  const taskkill = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'taskkill.exe');
  execFile(taskkill, ['/PID', String(child.pid), '/T', '/F'], {windowsHide:true, timeout:1500}, err => {
    if (err) child.kill();
    done();
  });
}

export async function discoverModels(agent) {
  const {id} = agent;
  const rpc = id === 'codex';
  if (!rpc && id !== 'antigravity' && id !== 'opencode') return [];
  const {bin, secret} = agent;
  if (!bin || !path.isAbsolute(bin) || /\.(cmd|bat)$/i.test(bin)) return [];
  const env = agentEnvironment(agent, process.env);
  const js = /\.[cm]?js$/i.test(bin);
  if (js && process.versions.electron) env.ELECTRON_RUN_AS_NODE = '1';
  const args = [rpc ? 'app-server' : 'models'];
  if (js) args.unshift(bin);
  const models = new Set();
  function add(value) {
    if (models.size >= maxModels || typeof value !== 'string' || value.length > 200 || !modelId.test(value)) return;
    if (secret?.value && value.includes(secret.value)) return;
    if (id === 'opencode' && !value.includes('/')) return;
    models.add(value);
  }

  return new Promise(resolve => {
    let child;
    try {
      child = spawn(js ? process.execPath : bin, args, {
        env, shell:false, windowsHide:true, detached:!win, stdio:[rpc ? 'pipe' : 'ignore', 'pipe', 'ignore'],
      });
    } catch { return resolve([]); }

    let stopped = false, complete = false, bytes = 0, request = 1;
    const timer = setTimeout(abort, 8000);
    function abort() {
      if (stopped) return;
      stopped = true;
      clearTimeout(timer);
      child.stdout.pause();
      stopTree(child, () => {
        child.stdin?.destroy();
        child.stdout.destroy();
        child.unref();
        resolve([]);
      });
    }
    child.on('error', abort);
    child.stdin?.on('error', abort);
    child.stdout.on('error', abort);
    child.stdout.on('data', chunk => {
      bytes += chunk.length;
      if (bytes > 1024 * 1024) abort();
    });
    child.on('close', code => {
      if (stopped) return;
      stopped = true;
      clearTimeout(timer);
      resolve(code === 0 && (!rpc || complete) ? [...models] : []);
    });

    const lines = createInterface({input:child.stdout, crlfDelay:Infinity});
    lines.on('error', abort);
    lines.on('line', line => {
      if (stopped || complete) return;
      if (!rpc) {
        // agy prints ID<TAB>display name; OpenCode prints provider/model.
        if (id === 'opencode') add(line.trim());
        else if (line.includes('\t')) add(line.split('\t', 1)[0]);
        return;
      }
      let msg;
      try { msg = JSON.parse(line); } catch { return; }
      if (msg?.id !== request || msg.method) return;
      if (msg.error || !msg.result) return abort();
      if (request === 1) {
        send({method:'initialized'});
      } else {
        if (!Array.isArray(msg.result.data)) return abort();
        for (const row of msg.result.data) if (row && !row.hidden) add(row.id ?? row.model);
      }
      const cursor = request === 1 ? undefined : msg.result.nextCursor;
      if (cursor != null && typeof cursor !== 'string') return abort();
      if (request > 1 && (!cursor || request >= 22 || models.size >= maxModels)) {
        complete = true;
        child.stdin.end(); // app-server exits on EOF, including through the npm wrapper.
        return;
      }
      send({id:++request, method:'model/list', params:{limit:100, cursor}});
    });
    function send(message) { child.stdin.write(JSON.stringify(message) + '\n'); }
    if (rpc) send({id:1, method:'initialize', params:{clientInfo:{name:'MorphoGem', version:'1.0'}}});
  });
}
