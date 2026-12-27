#!/usr/bin/env node
import fs from 'node:fs/promises';
import { callTripoDaemon } from './src/rpc.mjs';
import { runTripoAction } from './src/operations.mjs';
import path from 'node:path';
import { spawn, execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DAEMON_STATE_FILE = process.env.TRIPO_DAEMON_STATE_FILE
  ? path.resolve(process.env.TRIPO_DAEMON_STATE_FILE)
  : path.join(__dirname, '.daemon-state.json');
const sleep = ms => new Promise(r => setTimeout(r, ms));

async function ensureDependencies() {
  try {
    await fs.access(path.join(__dirname, 'node_modules', 'puppeteer-core'));
  } catch {
    const npmCmd = process.platform === 'win32' ? 'npm.cmd' : 'npm';
    console.error('[tripo_mcp] Installing dependencies on first run...');
    execFileSync(npmCmd, ['ci', '--no-audit', '--no-fund'], {
      cwd: __dirname,
      stdio: 'inherit',
      shell: process.platform === 'win32',
    });
  }
}

async function readDaemonState() {
  try {
    const state = JSON.parse(await fs.readFile(DAEMON_STATE_FILE, 'utf8'));
    const ping = await callTripoDaemon(state.port,state.token,'ping',{},1500);
    if (ping?.ok) return state;
  } catch {
    // daemon not running
  }
  return null;
}

async function ensureDaemon() {
  await ensureDependencies();
  let state = await readDaemonState();
  if (state) return state;

  const child = spawn(process.execPath, [path.join(__dirname, 'daemon.mjs')], {
    detached: true,
    stdio: 'ignore',
    windowsHide: true,
  });
  child.unref();

  for (let i = 0; i < 30; i++) {
    await sleep(200);
    state = await readDaemonState();
    if (state) return state;
  }
  throw new Error('Failed to start tripo_mcp background daemon');
}

function parseFlags(args) {
  if (args.length === 1 && args[0].trim().startsWith('{')) {
    return JSON.parse(args[0]);
  }
  const out = {};
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a === '--json-file' && args[i + 1]) {
      return { __jsonFile: args[++i] };
    }
    if (!a.startsWith('--')) continue;
    const key = a.slice(2).replace(/-([a-z])/g, (_, c) => c.toUpperCase());
    const next = args[i + 1];
    if (!next || next.startsWith('--')) {
      out[key] = true;
    } else {
      i++;
      if (key.endsWith('Id')) out[key] = next;
      else if (key === 'modelIds' || key === 'subdirs') out[key] = next.split(',').map(s => s.trim()).filter(Boolean);
      else if (next === 'true') out[key] = true;
      else if (next === 'false') out[key] = false;
      else if (/^-?\d+$/.test(next)) out[key] = Number.parseInt(next, 10);
      else out[key] = next;
    }
  }
  return out;
}

const USAGE = `Usage:
  node tripo_mcp/cli.mjs <action> [options | JSON | --json-file config.json]

Actions:
  status [--screenshot-path out.png]
  generate --front F.png --left L.png --right R.png --back B.png [--smart-mesh false|true] [--topology Quad|Triangle] [--ai-model H3.5|P2.0] [--polycount 25000] [--texture-quality 4K|8K] [--count 1] [--wait true]
  wait --created-op-id opId [--timeout-ms 600000]
  export [--model-id id] [--previous-op-id opId] --output-dir dir [--subdirs c1] [--format FBX|GLB] [--preset Blender] [--texture-resolution 4k|8k]
  generate_and_export --front F.png --left L.png --right R.png --back B.png [--smart-mesh false|true] [--topology Quad|Triangle] [--polycount 25000] [--texture-quality 4K|8K] --count 1 --output-dir dir
  upload_model --file-path model.fbx [--rotate-y 90]
  segment --file-path model.glb --output-dir dir
  retexture --file-path part.fbx --front-png f.png --back-png b.png [--smart-u-v true] [--texture-quality 4K|8K] --output-dir dir
  rig --file-path rig-input.fbx --output-dir dir
  stop`;

async function main() {
  const [action, ...rest] = process.argv.slice(2);
  if (!action || action === '--help' || action === '-h') {
    console.log(USAGE);
    return;
  }

  let params = parseFlags(rest);
  if (params.__jsonFile) {
    params = JSON.parse(await fs.readFile(path.resolve(params.__jsonFile), 'utf8'));
  }
  if (params.smartUV === undefined && Object.hasOwn(params, 'smartUv')) {
    params.smartUV = params.smartUv;
    delete params.smartUv;
  }

  const state = await ensureDaemon();
  const call = callTripoDaemon.bind(null,state.port,state.token);
  const result = Object.hasOwn(params,'effectId') ? await call(action,params) : await runTripoAction(call,action,params);
  console.log(JSON.stringify(result, null, 2));
}

main().catch(err => {
  console.error(err?.message || err);
  process.exitCode = 1;
});
