// MorphoGem In-App Antigravity CLI (agy) 5-Session Orchestrator & Headless Stream-JSON Runner
import fs from 'node:fs/promises';
import fsSync from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import crypto from 'node:crypto';
import {spawn, execFile} from 'node:child_process';
import {promisify} from 'node:util';
import {fileURLToPath} from 'node:url';
import {sameOrigin, atomicWrite, readSystemSettings} from './server-blender.mjs';
import {unpackProject} from './public/mgem-project.mjs';
import {runDirectGeneration} from './scripts/banana-generation.mjs';
import {imageSettings} from './server-banana.mjs';
import {imageRouteError, imageToolPolicy, nativeImageTask, verifyImageTurn} from './scripts/image-route.mjs';
import {watchImageOutput} from './scripts/image-watch.mjs';
import {observeAgyImages} from './scripts/agy-artifacts.mjs';
import {schedulerSettings} from './public/scheduler-settings.mjs';
import {capacityController, resourceGate} from './scripts/task-pool.mjs';
import {canScheduleImages, runViewWaves} from './scripts/view-waves.mjs';
import {runBranchWorkspaces} from './scripts/branch-workspaces.mjs';
import {
  AGY_MASTER_SESSION_META,
  AGY_STAGE_IDS,
  AGY_SESSION_STAGES,
  BLENDER_MODEL_STAGES,
  nodeInputStamp,
  viewsAuditFresh,
  frontPhase,
  splitAuditFresh,
  viewsAuditPassed,
  resolveUpstreamViewsNode,
  scorerPassed,
  getViewKeysForNode,
  ensureNodeGraph,
  getNode,
  resolveUpstreamMeshNode,
  resolveDownstreamScorerNode,
  selectAgyStageExecution,
} from './public/node-graph.mjs';
import {
  GOAL_COMPLETE_MARKER,
  GOAL_WAITING_USER_MARKER,
  computeLockedNodesForStage,
  buildStageSessionPrompt,
  buildGraphStatusSummary,
  buildMasterSessionPrompt,
} from './public/node-graph-prompts.mjs';
import {
  exportInputsForProject,
  prepareSplitAuditForNode,
  prepareViewsAuditForNode,
  runScoreBlenderNode,
} from './scripts/node-graph-cli.mjs';

const execFileAsync = promisify(execFile);
const defaultAppRoot = path.dirname(fileURLToPath(import.meta.url));

const MAX_LOGS_PER_SESSION = 200;
const MAX_TEXT_FIELD_LEN = 32768;

function trimText(val, maxLen = MAX_TEXT_FIELD_LEN) {
  const s = String(val || '');
  return s.length > maxLen ? s.slice(-maxLen) : s;
}

function defaultEmptyStageSession(stageId) {
  return {
    stage: stageId,
    conversationId: '',
    status: 'idle', // 'idle' | 'running' | 'completed' | 'error' | 'aborted'
    turnCount: 0,
    lastRunAt: null,
    targetNodeIds: [],
    lastPrompt: '',
    lastResponse: '',
    lastError: '',
    usage: {
      input_tokens: 0,
      output_tokens: 0,
      thinking_tokens: 0,
      cache_read_tokens: 0,
      total_tokens: 0,
    },
    logs: [],
  };
}

function createEmptySessionsMap() {
  const map = {};
  for (const id of AGY_STAGE_IDS) {
    map[id] = defaultEmptyStageSession(id);
  }
  return map;
}

export async function validateAgyCliExecutable(rawPath) {
  if (!rawPath || typeof rawPath !== 'string') return null;
  let cleaned = rawPath.trim().replace(/^"+|"+$/g, '');
  // Accept the Windows paths shown in Settings without invoking a shell.
  if (process.platform === 'win32') {
    cleaned = cleaned.replace(/%(LOCALAPPDATA|APPDATA|USERPROFILE|ProgramFiles|ProgramFiles\(x86\))%/gi,
      (token, key) => process.env[key] || token);
  }
  const home = process.env.USERPROFILE || process.env.HOME;
  if (home && /^~[\\/]/.test(cleaned)) cleaned = path.join(home, cleaned.slice(2));
  if (!cleaned) return null;
  try {
    const st = await fs.stat(cleaned);
    if (st.isDirectory()) {
      const candidates = process.platform === 'win32'
        ? ['agy.exe', 'agy.cmd', 'agy.bat']
        : ['agy'];
      for (const name of candidates) {
        const sub = path.join(cleaned, name);
        try {
          const sst = await fs.stat(sub);
          if (sst.isFile()) return path.resolve(sub);
        } catch {
          // try next
        }
      }
      return null;
    }
    if (!st.isFile()) return null;
    const base = path.basename(cleaned).toLowerCase();
    if (/^(agy|mock[-_]?agy)(\.(exe|cmd|bat|mjs|js|cjs))?$/.test(base)) {
      return path.resolve(cleaned);
    }
    return null;
  } catch {
    return null;
  }
}

async function resolveCommandOnPath(cmdName) {
  try {
    const finder = process.platform === 'win32' ? 'where.exe' : 'which';
    const {stdout} = await execFileAsync(finder, [cmdName], {timeout: 3000, windowsHide: true});
    const lines = String(stdout || '').split(/\r?\n/).map(l => l.trim()).filter(Boolean);
    for (const line of lines) {
      const valid = await validateAgyCliExecutable(line);
      if (valid) return valid;
    }
  } catch {
    // not on PATH
  }
  return null;
}

function knownAgyInstallLocations() {
  const out = [];
  const home = process.env.USERPROFILE || process.env.HOME || '';
  if (process.platform === 'win32') {
    const localApp = process.env.LOCALAPPDATA || (home ? path.join(home, 'AppData', 'Local') : '');
    const appData = process.env.APPDATA || (home ? path.join(home, 'AppData', 'Roaming') : '');
    if (localApp) {
      out.push(path.join(localApp, 'agy', 'bin', 'agy.exe'));
      out.push(path.join(localApp, 'agy', 'bin', 'agy.cmd'));
    }
    if (home) {
      out.push(path.join(home, '.local', 'bin', 'agy.exe'));
      out.push(path.join(home, '.local', 'bin', 'agy.cmd'));
    }
    if (appData) {
      out.push(path.join(appData, 'npm', 'agy.cmd'));
    }
  } else {
    if (home) {
      out.push(path.join(home, '.local', 'bin', 'agy'));
    }
    out.push('/usr/local/bin/agy', '/opt/homebrew/bin/agy', '/usr/bin/agy');
  }
  return out;
}

// Desktop caches its startup discovery in AGY_CLI. Only the explicit
// MorphoGem override should take precedence over the user's saved path.
function agyPathCandidates(settings) {
  return [process.env.MORPHOGEM_AGY_CLI, settings.agyCliPath, process.env.AGY_CLI,
    process.env.AGY_BIN, ...knownAgyInstallLocations()].filter(Boolean);
}

export async function findAgyCliExecutable(settings = null) {
  settings ??= await readSystemSettings();
  for (const loc of agyPathCandidates(settings)) {
    const valid = await validateAgyCliExecutable(loc);
    if (valid) return valid;
  }
  const onPath = await resolveCommandOnPath('agy');
  if (onPath) return onPath;
  return null;
}

export async function scanSystemAgyCandidates() {
  const found = [];
  const seen = new Set();
  const pushValid = async raw => {
    const v = await validateAgyCliExecutable(raw);
    if (v && !seen.has(v.toLowerCase())) {
      seen.add(v.toLowerCase());
      found.push(v);
    }
  };
  const settings = await readSystemSettings();
  for (const loc of agyPathCandidates(settings)) {
    await pushValid(loc);
  }
  const onPath = await resolveCommandOnPath('agy');
  if (onPath) await pushValid(onPath);
  return found;
}

function buildSpawnSpec(agyBin, args, spawnOpts = {}) {
  const lower = agyBin.toLowerCase();
  if (/\.(mjs|js|cjs)$/.test(lower)) {
    return {
      command: process.execPath,
      args: [agyBin, ...args],
      options: {...spawnOpts, shell: false, windowsHide: true},
    };
  }
  if (process.platform === 'win32' && /\.(cmd|bat)$/.test(lower)) {
    return {
      command: 'cmd.exe',
      args: ['/d', '/s', '/c', agyBin, ...args],
      options: {...spawnOpts, shell: false, windowsHide: true},
    };
  }
  return {
    command: agyBin,
    args,
    options: {...spawnOpts, shell: false, windowsHide: true},
  };
}

function runShortAgyCmd(agyBin, args, timeoutMs = 4500) {
  return new Promise(resolve => {
    const spec = buildSpawnSpec(agyBin, args, {stdio: ['ignore', 'pipe', 'pipe']});
    let stdout = '';
    let stderr = '';
    let settled = false;
    const finish = (code, errMsg = '') => {
      if (settled) return;
      settled = true;
      resolve({code, stdout: stdout.trim(), stderr: (stderr || errMsg).trim()});
    };
    let child;
    try {
      child = spawn(spec.command, spec.args, spec.options);
    } catch (err) {
      finish(1, err?.message || String(err));
      return;
    }
    const timer = setTimeout(() => {
      try { child.kill(); } catch {}
      finish(124, 'Command timed out');
    }, timeoutMs);
    timer.unref?.();
    child.stdout.on('data', d => { stdout = (stdout + d).slice(-16000); });
    child.stderr.on('data', d => { stderr = (stderr + d).slice(-8000); });
    child.on('error', err => {
      clearTimeout(timer);
      finish(1, err?.message || String(err));
    });
    child.on('close', code => {
      clearTimeout(timer);
      finish(code ?? 1);
    });
  });
}

export function parseAgyModelsOutput(raw) {
  const out = [];
  const seen = new Set();
  for (const line of String(raw || '').split(/\r?\n/)) {
    const trimmed = line.trim().replace(/^[*•-]\s+/, '');
    if (!trimmed || /^[-=]+$/.test(trimmed) || /\.\.\.$/.test(trimmed)) continue;
    const m = trimmed.match(/^([a-zA-Z0-9._:/-]+)\s*(.*)$/);
    if (!m) continue;
    const slug = m[1];
    if (/^(model|models|id|slug|name|available|fetching|loading|error|warning)$/i.test(slug)) continue;
    if (seen.has(slug)) continue;
    seen.add(slug);
    const label = m[2] ? m[2].trim() : slug;
    out.push({slug, label});
  }
  return out;
}

const MODEL_EMBEDDED_EFFORT_RE = /(?:^|[-_:/])(none|minimal|low|medium|high|xhigh|max)$/i;
const MODEL_FIXED_EFFORT_RE = /(?:^|[-_:/])orchestrator(?:[-_:/]|$)/i;
const AGY_EFFORT_CONFLICT_RE = /invalid model selection|conflicts?\s+with\s+--effort|unsupported[^\r\n]*effort|--effort[^\r\n]*(?:not supported|conflict|invalid)/i;

export function getModelEmbeddedEffort(model = '') {
  const m = String(model || '').trim();
  if (!m) return '';
  const match = m.match(MODEL_EMBEDDED_EFFORT_RE);
  return match ? match[1].toLowerCase() : '';
}

export function modelDisallowsEffortFlag(model = '') {
  const m = String(model || '').trim();
  if (!m) return false;
  return Boolean(getModelEmbeddedEffort(m) || MODEL_FIXED_EFFORT_RE.test(m));
}

export function sanitizeAgyModelEffortPair(model = '', effort = '') {
  const cleanModel = String(model || '').trim();
  const cleanEffort = String(effort || '').trim();
  if (!cleanModel || !cleanEffort) {
    return {model: cleanModel, effort: cleanEffort};
  }
  // agy CLI rejects `--model <effort-suffixed-slug> --effort <level>` when they conflict
  // (e.g. `--model gemini-4-neon-high --effort medium`) and fixed-budget orchestrator slugs.
  // When the model slug itself already specifies an effort tier or fixed budget, omit `--effort`
  // so the explicitly selected model variant always takes effect cleanly.
  if (modelDisallowsEffortFlag(cleanModel)) {
    return {model: cleanModel, effort: ''};
  }
  return {model: cleanModel, effort: cleanEffort};
}

export function normalizeStageStringMap(raw, maxLen = 120) {
  const out = {};
  for (const id of AGY_STAGE_IDS) {
    const val = raw && typeof raw === 'object' ? String(raw[id] || '').trim().slice(0, maxLen) : '';
    out[id] = val;
  }
  return out;
}

export function resolveEffectiveAgyModelConfig(sysCfg = {}, roleOrStage = 'master', {model = '', effort = ''} = {}) {
  const explicitModel = String(model || '').trim();
  const explicitEffort = String(effort || '').trim();
  const cfg = sysCfg && typeof sysCfg === 'object' ? sysCfg : {};
  const globalModel = String(cfg.agyModel || '').trim();
  const globalEffort = String(cfg.agyEffort || '').trim();

  if (roleOrStage === 'master') {
    const resolvedModel = explicitModel || String(cfg.agyMasterModel || '').trim() || globalModel;
    const resolvedEffort = explicitEffort || String(cfg.agyMasterEffort || '').trim() || globalEffort;
    return sanitizeAgyModelEffortPair(resolvedModel, resolvedEffort);
  }
  const st = AGY_STAGE_IDS.includes(roleOrStage) ? roleOrStage : '';
  const stageModel = st ? String(cfg.agyStageModels?.[st] || '').trim() : '';
  const stageEffort = st ? String(cfg.agyStageEfforts?.[st] || '').trim() : '';
  const resolvedModel = explicitModel || stageModel || String(cfg.agyWorkerModel || '').trim() || globalModel;
  const resolvedEffort = explicitEffort || stageEffort || String(cfg.agyWorkerEffort || '').trim() || globalEffort;
  return sanitizeAgyModelEffortPair(resolvedModel, resolvedEffort);
}

export async function probeAgyCliStatus() {
  const settings = await readSystemSettings();
  const agyPath = await findAgyCliExecutable(settings);
  const installCommand = process.platform === 'win32'
    ? 'irm https://antigravity.google/cli/install.ps1 | iex'
    : 'curl -fsSL https://antigravity.google/cli/install.sh | bash';

  const stageModels = normalizeStageStringMap(settings.agyStageModels, 120);
  const stageEfforts = normalizeStageStringMap(settings.agyStageEfforts, 32);
  const effectiveModels = {
    master: resolveEffectiveAgyModelConfig(settings, 'master').model,
    ...Object.fromEntries(AGY_STAGE_IDS.map(id => [id, resolveEffectiveAgyModelConfig(settings, id).model])),
  };
  const effectiveEfforts = {
    master: resolveEffectiveAgyModelConfig(settings, 'master').effort,
    ...Object.fromEntries(AGY_STAGE_IDS.map(id => [id, resolveEffectiveAgyModelConfig(settings, id).effort])),
  };

  const base = {
    ok: true,
    architecture: 'master-dispatch',
    installed: Boolean(agyPath),
    agyPath: agyPath || '',
    configuredPath: settings.agyCliPath || '',
    version: '',
    authenticated: false,
    authStatusMessage: '',
    models: [],
    model: settings.agyModel || '',
    effort: settings.agyEffort || '',
    masterModel: settings.agyMasterModel || '',
    masterEffort: settings.agyMasterEffort || '',
    workerModel: settings.agyWorkerModel || '',
    workerEffort: settings.agyWorkerEffort || '',
    stageModels,
    stageEfforts,
    effectiveModels,
    effectiveEfforts,
    autoApprove: settings.agyAutoApprove !== false,
    timeoutSec: Number.isFinite(Number(settings.agyTimeoutSec)) ? Number(settings.agyTimeoutSec) : 0,
    installCommand,
    masterMeta: AGY_MASTER_SESSION_META,
    stages: AGY_SESSION_STAGES,
  };
  if (!agyPath) return base;

  const [verRes, authRes, modelsRes] = await Promise.all([
    runShortAgyCmd(agyPath, ['--version'], 4000),
    runShortAgyCmd(agyPath, ['login', '--status'], 4500),
    runShortAgyCmd(agyPath, ['models'], 4500),
  ]);

  base.version = (verRes.stdout || verRes.stderr || '').split(/\r?\n/)[0] || '';
  base.authenticated = authRes.code === 0;
  base.authStatusMessage = authRes.stdout || authRes.stderr || (base.authenticated ? 'Authenticated' : 'Not signed in');
  if (modelsRes.code === 0 && modelsRes.stdout) {
    base.models = parseAgyModelsOutput(modelsRes.stdout);
  }
  return base;
}

async function readBodyBuffer(req, maxBytes = 1536 * 1024 * 1024) {
  const chunks = [];
  let total = 0;
  for await (const c of req) {
    total += c.length;
    if (total > maxBytes) throw Error('Payload exceeds maximum allowed size');
    chunks.push(c);
  }
  return Buffer.concat(chunks);
}

const MAX_DISPATCH_HISTORY = 50;

// Only independent, read-only audits may share this pool. Each has a private work directory.
// Drain in-flight helpers before releasing the project slot, including on cancellation/error.
export async function prepareAuditBatch(nodes, prepare, assertCurrent, limit = 2) {
  const queue = [...new Set(nodes.map(n => n.id))];
  const results = new Array(queue.length);
  let cursor = 0;
  let failure;
  async function consume() {
    try {
      while (!failure && cursor < queue.length) {
        assertCurrent();
        const index = cursor++;
        results[index] = await prepare(queue[index]);
      }
    } catch (err) {
      failure ??= err || Error('Audit preparation failed');
    }
  }
  await Promise.all(Array.from({length: Math.min(limit, queue.length)}, consume));
  assertCurrent();
  if (failure) throw failure;
  return results;
}

function scoreMatchesInputs(graph, model, scorer, stage) {
  const data = scorer?.data;
  if (!BLENDER_MODEL_STAGES.includes(stage) || !Number.isFinite(data?.currentScore) || data.evaluatedStage !== stage) return false;
  if (!data.completedStamp) return true; // legacy projects
  try {
    const prev = JSON.parse(data.completedStamp);
    const now = JSON.parse(nodeInputStamp(graph, scorer.id));
    // A threshold edit alone does not invalidate the rendered image.
    return prev[0] === 'model_scorer' && prev[1] === now[1] && prev[2] === stage &&
      resolveUpstreamMeshNode(graph, scorer.id)?.id === model.id &&
      JSON.stringify(prev[4]) === JSON.stringify(now[4]) && JSON.stringify(prev[5] ?? []) === JSON.stringify(now[5]);
  } catch {
    return false;
  }
}

async function findScoreBoard(dir, stage, doc) {
  const name = `${stage === 'clay_assembly' ? 'clay' : stage}_audit_board.png`;
  const candidates = [path.join(dir, `render_${stage}`, name), path.join(dir, name)];
  // Older workers stored numbered boards directly in score_<id>. Never pick a random render.
  if (!doc?.sha256 && stage === 'clay') {
    const legacy = (await fs.readdir(dir).catch(() => [])).filter(f => /^board_round\d+\.png$/i.test(f));
    candidates.push(...legacy.sort((a, b) => b.localeCompare(a, 'en', {numeric: true})).map(f => path.join(dir, f)));
  }
  for (const file of candidates) {
    const stat = await fs.stat(file).catch(() => null);
    if (!stat?.isFile() || !stat.size) continue;
    if (doc?.sha256) {
      const bytes = await fs.readFile(file).catch(() => null);
      if (!bytes || crypto.createHash('sha256').update(bytes).digest('hex') !== doc.sha256) continue;
    }
    return file.replace(/\\/g, '/');
  }
  return '';
}

export function createAgySessionManager({sessionMgr, appRoot = defaultAppRoot, getServerOrigin = null, bananaConnect, codexGenerate, imageIdleMs = 12 * 60 * 1000, isolatedBranch = false, slots = null, imageRecovery = {}} = {}) {
  const capacity = capacityController();
  function useSlot(resource, task) {
    if (!slots) return task();
    const run = workerRun;
    return slots[resource](() => {assertRunCurrent(run); return task();});
  }
  function stopChildren(run) {
    run?.controller?.abort();
    for (const child of run?.children || []) child.kill('SIGTERM');
    for (const manager of run?.managers || []) manager.close();
  }
  const sseClients = new Set();
  let loadedProjectId = '';
  let loadedProjectDir = '';
  let masterSession = defaultEmptyStageSession('master');
  let sessions = createEmptySessionsMap();
  let dispatches = [];
  let masterRun = null; // { child, aborted, goalMode, goalRound, maxGoalRounds, freshWorkers }
  let workerRun = null; // { stage, dispatchId, child, aborted, loopMode }

  // graph is the disposable prompt copy, never the shared preparation snapshot.
  async function discoverExistingWorkFiles(projectDir, graph, targetNodeIds, activeStage, exportedInputs) {
    const out = {};
    if (!projectDir || !graph) return out;
    const workDir = path.join(projectDir, 'work');
    const idSet = Array.isArray(targetNodeIds) && targetNodeIds.length ? new Set(targetNodeIds) : null;
    const modelNodes = (graph.nodes || []).filter(
      n => n.type === 'blender_model' && (!idSet || idSet.has(n.id))
    );
    for (const mn of modelNodes) {
      const scriptPath = path.join(workDir, `${mn.id}_clay_build.py`);
      const blendPath = path.join(workDir, `${mn.id}.blend`);
      const entry = {
        buildScriptPath: fsSync.existsSync(scriptPath) ? scriptPath.replace(/\\/g, '/') : '',
        blendPath: fsSync.existsSync(blendPath) ? blendPath.replace(/\\/g, '/') : '',
        latestBoardPath: '',
      };
      const sc = resolveDownstreamScorerNode(graph, mn.id);
      const stage = mn.params?.stage || 'clay';
      const relevant = activeStage === 'clay' ? ['clay', 'clay_assembly'].includes(stage) :
        activeStage === 'uv_coloring' && ['coloring', 'material'].includes(stage);
      if (relevant && scoreMatchesInputs(graph, mn, sc, stage)) {
        entry.latestBoardPath = await findScoreBoard(path.join(workDir, `score_${sc.id}`), stage, sc.data.boardImage);
      } else if (sc?.data && ['clay', 'uv_coloring'].includes(activeStage)) {
        sc.data = {...sc.data, currentScore: null, aiAudit: null, defects: [], surfaceDefects: []};
      }
      out[mn.id] = entry;
    }
    const designNodes = (graph.nodes || []).filter(
      n => n.type === 'part_design' && (!idSet || idSet.has(n.id))
    );
    for (const pd of designNodes) {
      if (!splitAuditFresh(pd, graph)) {
        if (pd.data) pd.data.splitAudit = null;
        continue;
      }
      const existingBoard = exportedInputs.inputs.find(n => n.nodeId === pd.id && n.type === pd.type)?.latestSplitAuditBoardPath;
      if (existingBoard) {
        out[pd.id] = {
          latestSplitAuditBoardPath: existingBoard.replace(/\\/g, '/'),
        };
      }
    }
    const viewNodes = (graph.nodes || []).filter(
      n => (n.type === 'part_views' || n.type === 'balance_views') && (!idSet || idSet.has(n.id))
    );
    for (const vn of viewNodes) {
      if (!viewsAuditFresh(vn, graph)) continue;
      const existingBoard = exportedInputs.inputs.find(n => n.nodeId === vn.id && n.type === vn.type)?.viewsAudit?.latestBoardPath;
      if (existingBoard) {
        out[vn.id] = {
          latestViewsAuditBoardPath: existingBoard.replace(/\\/g, '/'),
        };
      }
    }
    return out;
  }

  function broadcastEvent(eventName, payload = {}) {
    if (!sseClients.size) return;
    const msg = `data: ${JSON.stringify({event: eventName, ...payload})}\n\n`;
    for (const client of [...sseClients]) {
      try {
        client.write(msg);
      } catch {
        sseClients.delete(client);
      }
    }
  }

  function sessionsFileForDir(dir) {
    return dir ? path.join(path.resolve(dir), 'work', 'agy-sessions.json') : '';
  }

  function getSessionObj(stageId) {
    return stageId === 'master' ? masterSession : sessions[stageId] || null;
  }

  function normalizeLoadedSession(stageId, raw) {
    if (!raw || typeof raw !== 'object') return defaultEmptyStageSession(stageId);
    return {
      ...defaultEmptyStageSession(stageId),
      ...raw,
      stage: stageId,
      status: raw.status === 'running' ? 'aborted' : (raw.status || 'idle'),
      logs: Array.isArray(raw.logs) ? raw.logs.slice(-MAX_LOGS_PER_SESSION) : [],
    };
  }

  let loadedProjectKey = '';
  let loading = null;
  const isRunning = () => Boolean(masterRun || workerRun);
  const projectKey = active => JSON.stringify([active?.id, active?.directory, active?.path]);
  const conflict = message => Object.assign(Error(message), {statusCode: 409});

  function assertRunCurrent(run) {
    if (run.aborted) throw Object.assign(Error('Session stopped by user / 会话已停止'), {code: 'AGY_ABORTED'});
    if (run.key !== projectKey(sessionMgr?.getState?.()?.active)) {
      throw conflict('Active project changed during agy run.');
    }
  }

  // Reserve synchronously, including session loading, graph selection and beginInternalStageRun.
  // Only the private loop implementation can reuse an already reserved worker slot.
  async function withRunSlot(kind, params, execute) {
    sessionMgr?.assertProjectStable?.();
    const master = kind === 'master';
    if (workerRun || (masterRun && (master || params.dispatchedBy !== 'master' || masterRun.aborted))) {
      throw conflict('Another agy session is already running. / 已有会话正在运行。');
    }
    const active = sessionMgr?.getState?.()?.active;
    const run = {key: projectKey(active), child: null, aborted: false, stage: params.stage || kind, loopMode: kind === 'loop',
      children:new Set(), managers:new Set(), controller:new AbortController()};
    if (master) masterRun = run;
    else workerRun = run;
    try {
      await ensureProjectSessionsLoaded();
      assertRunCurrent(run);
      return await execute(params, {...active});
    } finally {
      if (master) masterRun = null;
      else workerRun = null;
    }
  }

  const runMasterSession = (params = {}) => withRunSlot('master', params, executeMaster);
  const runStageSession = (params = {}) => withRunSlot('worker', params, executeWithReview);

  // Goal dispatches from the master can immediately score a committed batch. A
  // redundant explicit scoring request in the same turn reuses only that exact result.
  async function executeWithReview(params, active) {
    const master = masterRun;
    if (isolatedBranch || !master?.goalMode || params.dispatchedBy !== 'master' || !master.limits?.enabled) {
      return executeStage(params,active);
    }
    const key = ids => JSON.stringify([...(ids || [])].sort());
    const digest = async () => crypto.createHash('sha256').update(await fs.readFile(active.path)).digest('hex');
    const previous = master.autoReview;
    master.autoReview = null;
    if (params.stage === 'scoring' && previous && previous.round === master.goalRound && previous.ids === key(params.targetNodeIds) && previous.hash === await digest()) return previous.result;
    const result = await executeStage(params,active);
    if (!workerRun.reviewIds?.length) return result;
    const ids = workerRun.reviewIds;
    workerRun.reviewIds = null;
    assertRunCurrent(workerRun);
    const review = await executeStage({stage:'scoring',targetNodeIds:ids,forceNewSession:true,dispatchedBy:'master',locale:params.locale},active);
    master.autoReview = {round:master.goalRound,ids:key(ids),hash:await digest(),result:review};
    return {...result,graphSummary:review.graphSummary,autoReviewId:review.dispatchId,summary:`${result.summary}\n[Auto review ${review.dispatchId}] ${review.summary}`};
  }
  const runClosedLoop = (params = {}) => withRunSlot('loop', params, executeLoop);

  async function ensureProjectSessionsLoaded() {
    const active = sessionMgr?.getState?.()?.active || null;
    const key = projectKey(active);
    if ((masterRun && masterRun.key !== key) || (workerRun && workerRun.key !== key)) {
      throw conflict('Cannot switch agy projects while running.');
    }
    if (key === loadedProjectKey) return;
    if (loading?.key !== key) loading = {key, promise: loadProjectSessions(active, key)};
    const pending = loading;
    try {
      await pending.promise;
    } finally {
      if (loading === pending) loading = null;
    }
    if (key !== loadedProjectKey || key !== projectKey(sessionMgr?.getState?.()?.active)) {
      throw conflict('Active project changed while loading agy sessions.');
    }
  }

  async function loadProjectSessions(active, key) {
    const curId = active?.id || '';
    const curDir = active?.directory || (active?.path ? path.dirname(active.path) : '');
    const sf = sessionsFileForDir(curDir);
    let parsed;
    if (sf) {
      try {
        parsed = JSON.parse(await fs.readFile(sf, 'utf8'));
      } catch {
        // Missing or invalid session file: start clean.
      }
    }
    // Publish the entire snapshot together; a stale read must never replace a live run.
    if (key !== projectKey(sessionMgr?.getState?.()?.active) || key === loadedProjectKey) return;
    loadedProjectKey = key;
    loadedProjectId = curId;
    loadedProjectDir = curDir;
    if (parsed?.projectId && parsed.projectId !== curId) parsed = null;
    const srcMap = parsed?.sessions || parsed || {};
    masterSession = normalizeLoadedSession('master', parsed?.master || srcMap.master);
    sessions = createEmptySessionsMap();
    for (const id of AGY_STAGE_IDS) sessions[id] = normalizeLoadedSession(id, srcMap[id]);
    dispatches = Array.isArray(parsed?.dispatches)
      ? parsed.dispatches.slice(-MAX_DISPATCH_HISTORY).map(d => d?.status === 'running' ? {...d, status: 'aborted'} : d)
      : [];
  }

  async function persistSessions() {
    const sf = sessionsFileForDir(loadedProjectDir);
    if (!sf) return;
    await atomicWrite(
      sf,
      Buffer.from(
        JSON.stringify(
          {
            version: 2,
            architecture: 'master-dispatch',
            projectId: loadedProjectId,
            updatedAt: new Date().toISOString(),
            master: masterSession,
            sessions,
            dispatches,
          },
          null,
          2
        ),
        'utf8'
      )
    );
  }

  function appendSessionLog(stageId, entry) {
    const s = getSessionObj(stageId);
    if (!s) return;
    s.logs.push({
      ts: new Date().toISOString(),
      ...entry,
    });
    if (s.logs.length > MAX_LOGS_PER_SESSION) {
      s.logs = s.logs.slice(-MAX_LOGS_PER_SESSION);
    }
  }

  function syncMasterDispatchCard(dispatchRec) {
    if (!dispatchRec?.id) return;
    const existing = masterSession.logs.find(
      e => e.kind === 'dispatch' && e.dispatchId === dispatchRec.id
    );
    const fields = {
      kind: 'dispatch',
      dispatchId: dispatchRec.id,
      stage: dispatchRec.stage,
      subStage: dispatchRec.subStage || dispatchRec.stage,
      taskBrief: dispatchRec.taskBrief || '',
      targetNodeIds: dispatchRec.targetNodeIds || [],
      status: dispatchRec.status,
      freshSession: dispatchRec.freshSession !== false,
      goalRound: dispatchRec.goalRound ?? null,
      durationMs: dispatchRec.durationMs ?? null,
      model: dispatchRec.model || '',
      effort: dispatchRec.effort || '',
      conversationId: dispatchRec.conversationId || '',
      summary: dispatchRec.summary || '',
      scoreResults: dispatchRec.scoreResults || null,
      error: dispatchRec.error || '',
      finishedAt: dispatchRec.finishedAt || null,
    };
    if (existing) {
      Object.assign(existing, fields);
    } else {
      appendSessionLog('master', fields);
    }
  }

  function snapshotSessionsPayload() {
    return {
      ok: true,
      architecture: 'master-dispatch',
      projectId: loadedProjectId || null,
      activeStage: workerRun?.stage || (masterRun ? 'master' : null),
      activeDispatchId: workerRun?.dispatchId || null,
      running: isRunning(),
      masterRunning: Boolean(masterRun),
      workerRunning: Boolean(workerRun),
      loopRunning: Boolean(workerRun?.loopMode),
      goalRunning: Boolean(masterRun?.goalMode),
      goalRound: masterRun?.goalRound || 0,
      maxGoalRounds: masterRun?.maxGoalRounds || 0,
      freshWorkers: masterRun ? Boolean(masterRun.freshWorkers) : true,
      masterMeta: AGY_MASTER_SESSION_META,
      stages: AGY_SESSION_STAGES,
      master: masterSession,
      sessions,
      dispatches,
    };
  }

  async function readGraphSummaryForPath(projectPath) {
    try {
      if (!projectPath || !fsSync.existsSync(projectPath)) return null;
      const unpacked = await unpackProject(await fs.readFile(projectPath));
      return buildGraphStatusSummary(unpacked.project);
    } catch {
      return null;
    }
  }

  async function runSingleAgyTurn({
    stageId,
    projectDir,
    prompt,
    convId = '',
    locale = 'zh-CN',
    model = '',
    effort = '',
    autoApprove = true,
    timeoutSec = 0,
    dispatchId = null,
    extraEnv = null,
    isolated = null,
    artifacts = null,
    retryLogPath = '',
    _retriedWithoutEffort = false,
  }) {
    const agyBin = await findAgyCliExecutable();
    if (!agyBin) {
      const err = Error(
        locale === 'en'
          ? 'Antigravity CLI (agy) not found. Configure agy.exe in Studio Settings or install it first.'
          : '未检测到本机 agy CLI 可执行文件，请在右上角「⚙ 设置」中指定 agy.exe 路径或先安装 Antigravity CLI。'
      );
      err.code = 'AGY_NOT_FOUND';
      err.statusCode = 400;
      throw err;
    }

    const {model: cliModel, effort: cliEffort} = sanitizeAgyModelEffortPair(model, effort);
    const cliArgs = ['--input-format', 'stream-json', '--output-format', 'stream-json', '--settings', imageToolPolicy];
    if (retryLogPath) cliArgs.push('--log-file', retryLogPath);
    if (convId) cliArgs.push('--conversation', convId);
    if (autoApprove) cliArgs.push('--dangerously-skip-permissions');
    if (cliModel) cliArgs.push('--model', cliModel);
    if (cliEffort) cliArgs.push('--effort', cliEffort);
    if (timeoutSec > 0) cliArgs.push('--print-timeout', `${timeoutSec}s`);
    if (!isolated) cliArgs.push('--add-dir', appRoot);
    if (path.resolve(projectDir) !== path.resolve(appRoot)) {
      cliArgs.push('--add-dir', projectDir);
    }

    const originUrl = typeof getServerOrigin === 'function' ? String(getServerOrigin() || '').trim() : '';
    const childEnv = {...process.env};
    if (originUrl) childEnv.MORPHOGEM_ORIGIN = originUrl;
    if (isolated || isolatedBranch) {
      delete childEnv.MORPHOGEM_ORIGIN;
      delete childEnv.MORPHOGEM_SESSION_FILE;
      delete childEnv.MORPHOGEM_PROJECTS_ROOT;
    }
    if (extraEnv && typeof extraEnv === 'object') {
      for (const [k, v] of Object.entries(extraEnv)) {
        if (v !== undefined && v !== null) childEnv[k] = String(v);
      }
    }

    const spec = buildSpawnSpec(agyBin, cliArgs, {
      cwd: projectDir,
      stdio: ['pipe', 'pipe', 'pipe'],
      env: childEnv,
    });

    const isMaster = stageId === 'master';
    const run = isMaster ? masterRun : workerRun;
    assertRunCurrent(run);
    const child = spawn(spec.command, spec.args, spec.options);
    if (isMaster && masterRun) masterRun.child = child;
    if (isolated) {
      run.children.add(child);
      child.once('close',()=>run.children.delete(child));
      isolated.child = child;
    } else if (!isMaster && workerRun) workerRun.child = child;

    const sess = isolated ? defaultEmptyStageSession(stageId) : getSessionObj(stageId);
    let stdoutBuf = '';
    let stderrText = '';
    let accumulatedResp = '';
    let finalResult = null;

    const handleNdjsonLine = line => {
      const trimmed = line.trim();
      if (!trimmed) return;
      let evt;
      try {
        evt = JSON.parse(trimmed);
      } catch {
        if (isolated) return;
        appendSessionLog(stageId, {kind: 'system', text: trimmed});
        broadcastEvent('text-delta', {stage: stageId, dispatchId, text: `${trimmed}\n`});
        return;
      }

      // Parallel workers intentionally suppress normal UI events. Bind their own
      // conversation before that early return, never the shared stage session.
      const imageCid = evt?.init?.conversation_id || evt?.conversation_id || evt?.step_update?.conversation_id || evt?.result?.conversation_id;
      if (imageCid) artifacts?.bind(imageCid);
      if (isolated && evt?.event !== 'result') {
        if (evt?.event === 'init') sess.conversationId = evt.conversation_id || evt.init?.conversation_id || '';
        return;
      }
      if (evt?.event === 'init') {
        const cid = evt.conversation_id || evt.init?.conversation_id || '';
        if (cid) {
          sess.conversationId = cid;
          broadcastEvent('session-state', {stage: stageId, dispatchId, session: sess});
        }
        return;
      }

      if (evt?.event === 'step_update' && evt.step_update) {
        const su = evt.step_update;
        if (su.conversation_id && !sess.conversationId) {
          sess.conversationId = su.conversation_id;
        }
        if (su.step_type === 'agent_response' && su.text_delta) {
          accumulatedResp += su.text_delta;
          sess.lastResponse = trimText(accumulatedResp);
          const lastLog = sess.logs[sess.logs.length - 1];
          if (lastLog && lastLog.kind === 'text' && lastLog.stepIndex === su.step_index) {
            lastLog.text = trimText(lastLog.text + su.text_delta, 12000);
          } else {
            appendSessionLog(stageId, {
              kind: 'text',
              stepIndex: su.step_index,
              text: trimText(su.text_delta, 12000),
            });
          }
          broadcastEvent('text-delta', {
            stage: stageId,
            dispatchId,
            stepIndex: su.step_index,
            state: su.state || 'ACTIVE',
            text: su.text_delta,
          });
        } else if (su.step_type === 'tool' || su.tool_name) {
          const tName = su.tool_name || su.tool_info?.name || 'tool';
          const tState = su.state || 'DONE';
          const dur = su.duration_seconds;
          const errMsg = su.tool_info?.error?.message || '';
          const summaryTxt = errMsg
            ? `${tName} [${tState}] (${errMsg})`
            : dur != null
              ? `${tName} [${tState}] (${Number(dur).toFixed(2)}s)`
              : `${tName} [${tState}]`;
          appendSessionLog(stageId, {
            kind: 'tool',
            stepIndex: su.step_index,
            error: errMsg || null,
            toolName: tName,
            state: tState,
            durationSec: dur ?? null,
            text: summaryTxt,
          });
          if (!isMaster) {
            sessionMgr?.updateInternalProgress?.(`${tName} (${tState})...`);
          }
          broadcastEvent('tool-step', {
            stepIndex: su.step_index,
            stage: stageId,
            dispatchId,
            toolName: tName,
            state: tState,
            durationSec: dur ?? null,
            error: errMsg || null,
          });
        }
        return;
      }

      if (evt?.event === 'result') {
        finalResult = evt.result;
        if (!finalResult) return;
        if (finalResult.conversation_id) {
          sess.conversationId = finalResult.conversation_id;
        }
        if (typeof finalResult.response === 'string' && finalResult.response.length > 0) {
          accumulatedResp = finalResult.response;
          sess.lastResponse = trimText(accumulatedResp);
        }
        if (finalResult.usage && typeof finalResult.usage === 'object') {
          sess.usage = {...sess.usage, ...finalResult.usage};
        }
      }
    };

    child.stdout.setEncoding('utf8');
    child.stdout.on('data', chunk => {
      stdoutBuf += chunk;
      let nlIdx;
      while ((nlIdx = stdoutBuf.indexOf('\n')) >= 0) {
        const line = stdoutBuf.slice(0, nlIdx);
        stdoutBuf = stdoutBuf.slice(nlIdx + 1);
        handleNdjsonLine(line);
      }
    });

    child.stderr.on('data', chunk => {
      const txt = chunk.toString('utf8');
      stderrText = trimText(stderrText + txt, 8000);
    });

    const payload = JSON.stringify({event: 'user', message: {content: prompt}}) + '\n';
    let inputError;
    child.stdin.on('error', err => { inputError = err; });
    child.stdin.end(payload, 'utf8');

    const exitCode = await new Promise((resolve, reject) => {
      child.on('error', err => reject(err));
      child.on('close', code => resolve(code ?? 1));
    });

    if (stdoutBuf.trim()) {
      handleNdjsonLine(stdoutBuf);
    }
    const slotAfter = isMaster ? masterRun : workerRun;
    if (slotAfter && slotAfter.child === child) {
      slotAfter.child = null;
    }

    assertRunCurrent(run);
    if (exitCode !== 0 || inputError) {
      const errDetail = finalResult?.error || stderrText.trim() || inputError?.message || `agy CLI exited with code ${exitCode}`;
      if (
        !_retriedWithoutEffort &&
        cliModel &&
        cliEffort &&
        !accumulatedResp &&
        AGY_EFFORT_CONFLICT_RE.test(errDetail)
      ) {
        sess.lastEffort = '';
        appendSessionLog(stageId, {
          kind: 'system',
          text: locale === 'en'
            ? `Model "${cliModel}" conflicts with --effort "${cliEffort}"; retrying without --effort.`
            : `模型 "${cliModel}" 与 --effort "${cliEffort}" 冲突，已自动省略 --effort 重试。`,
        });
        return runSingleAgyTurn({
          stageId,
          projectDir,
          prompt,
          convId,
          locale,
          model: cliModel,
          effort: '',
          autoApprove,
          timeoutSec,
          dispatchId,
          extraEnv, isolated, artifacts, retryLogPath,
          _retriedWithoutEffort: true,
        });
      }
      throw Error(errDetail);
    }
    if (finalResult?.status !== 'SUCCESS' || finalResult.error ||
        typeof finalResult.response !== 'string' || !finalResult.response.trim()) {
      throw Error(finalResult?.error || `Missing or invalid agy CLI result (${finalResult?.status || 'no status'})`);
    }
    sess.lastResponse = trimText(finalResult.response);

    return {
      conversationId: sess.conversationId,
      response: sess.lastResponse,
      usage: sess.usage,
      result: finalResult,
    };
  }

  function buildGoalRoundFeedback(round, maxRounds, summary, roundDispatches = [], guardReason = '', locale = 'zh-CN') {
    const isEn = locale === 'en';
    const lines = [];
    if (guardReason) {
      lines.push(guardReason);
    }
    if (roundDispatches.length > 0) {
      const dispSummary = roundDispatches.map(d => {
        const scPart = Array.isArray(d.scoreResults) && d.scoreResults.length
          ? ` [${d.scoreResults.map(r => `${r.scorerNodeId}:${r.score}%/${r.target_score}% ${r.passed ? 'PASS' : 'FAIL'}`).join(', ')}]`
          : '';
        return `${d.stage}(${d.status}${scPart})`;
      }).join(' -> ');
      lines.push(isEn
        ? `- Round ${round} Dispatches Executed: ${dispSummary}`
        : `- 第 ${round} 轮已派发执行: ${dispSummary}`);
    } else {
      lines.push(isEn
        ? `- Round ${round} dispatched 0 workers.`
        : `- 第 ${round} 轮尚未派发任何子会话。`);
    }
    if (summary?.unpassedSplitAudits?.length) {
      lines.push(isEn ? '- Unpassed Split Structural Audits on Disk (.mgem):' : '- 磁盘 `.mgem` 尚未通过结构打分审计的拆分件:');
      for (const pd of summary.unpassedSplitAudits) {
        const actions = (pd.splitRepairActions || []).slice(0, 3).join(' | ');
        lines.push(
          `  * ${pd.id} (${pd.partName}, threshold>=${pd.splitThreshold}%): score=${pd.splitAuditScore ?? 'unaudited'}%` +
          (pd.bomOverGrouped ? ' [BOM_OVER_GROUPED]' : '') +
          (actions ? ` | repair: ${actions}` : '')
        );
      }
    }
    if (summary?.unpassedViewsAudits?.length) {
      lines.push(isEn ? '- Unpassed Multi-View Alignment Audits on Disk (.mgem):' : '- 磁盘 `.mgem` 尚未通过多视结构对齐审计的视图节点:');
      for (const vn of summary.unpassedViewsAudits) {
        const repV = (vn.viewsRepairViews || []).join(',');
        const actions = (vn.viewsRepairActions || []).slice(0, 3).join(' | ');
        lines.push(
          `  * ${vn.id} (${vn.partName}, threshold>=${vn.viewsThreshold}%): score=${vn.viewsAuditScore ?? 'unaudited'}%, quant=${vn.viewsAuditQuantScore ?? '--'}%` +
          ` | frontPhase=${vn.frontPhase}, ${vn.filledViews}/${vn.expectedViews}` +
          (repV ? ` | repairViews=[${repV}]` : '') +
          (actions ? ` | repair: ${actions}` : '')
        );
      }
    }
    if (summary?.unpassedScorers?.length) {
      lines.push(isEn ? '- Unpassed Scorer Thresholds on Disk (.mgem):' : '- 磁盘 `.mgem` 尚未达标的打分节点:');
      for (const sc of summary.unpassedScorers) {
        const actions = (sc.repairActions || []).slice(0, 3).join(' | ');
        lines.push(
          `  * ${sc.id} (${sc.activeStage}, model=${sc.upstreamModelId || '?'}): score=${sc.currentScore ?? 'unscored'}% < threshold=${sc.effectiveThreshold}%` +
          (sc.scoreGap != null ? ` (gap -${sc.scoreGap}%)` : '') +
          (actions ? ` | repair: ${actions}` : '')
        );
      }
    }
    lines.push(isEn
      ? `Proceed to Round ${round + 1}/${maxRounds}: dispatch fresh clean specialist worker(s) to close any remaining gaps, then run a fresh scoring worker. Emit ${GOAL_COMPLETE_MARKER} only after all targets pass on disk.`
      : `请继续第 ${round + 1}/${maxRounds} 轮：派发纯净新子会话修补上述缺口并重跑全新打分复测；全部目标真实达标后再输出 ${GOAL_COMPLETE_MARKER}。`);
    return lines.join('\n');
  }

  function evaluateGoalGroundTruth(graphSummary, runDispatches = [], {intentStage = null, targetNodeIds = [], userMessage = ''} = {}) {
    if (!Array.isArray(graphSummary?.nodes)) {
      return {okToComplete: false, reason: 'Cannot verify goal: on-disk .mgem graph summary unavailable.'};
    }
    const msgText = String(userMessage || '');
    // A request to report a score once is not an instruction to iterate until PASS.
    const wantsPass = /(达标|通过|阈值|合格|闭环|迭代|直到|至少|不低于|达到|满足|>=|≥|\b(pass(?:es|ed|ing)?|threshold|until|at least|iterate|loop|meet|exceed)\b|\d+(?:\.\d+)?\s*[%％分])/i.test(msgText);
    const scoreOnly = intentStage === 'scoring' && !wantsPass;
    const touchedIds = new Set(Array.isArray(targetNodeIds) ? targetNodeIds.filter(Boolean) : []);
    for (const d of runDispatches) {
      for (const id of d.targetNodeIds || []) touchedIds.add(id);
    }

    // 1. Verify Split Structural Audits on audited `part_design` nodes when split workflow is in scope
    const msgMentionsSplitAudit = /(拆件|拆分|审计|结构|bom|split|audit|hallucinat)/i.test(msgText);
    const dispatchedSplitOnPd = runDispatches.some(d => d.stage === 'split' && d.status === 'completed' && d.subStage !== 'auto_split');
    const allAuditedPds = (graphSummary.nodes || []).filter(n => n.type === 'part_design' && n.enableSplitAudit && !n.confirmed);
    const shouldVerifySplits = Boolean(
      allAuditedPds.length > 0 && (
        intentStage === 'split' ||
        dispatchedSplitOnPd ||
        (!scoreOnly && msgMentionsSplitAudit && intentStage !== 'clay' && intentStage !== 'uv_coloring' && intentStage !== 'views') ||
        (intentStage === 'scoring' && wantsPass && allAuditedPds.some(pd => touchedIds.has(pd.id))) ||
        (!intentStage && ['split', 'scoring'].includes(graphSummary.nextStage) && graphSummary.nextSubStage !== 'views_audit' && allAuditedPds.some(pd => pd.hasImage && !pd.splitAuditPassed))
      )
    );
    if (shouldVerifySplits) {
      let relevantPds = touchedIds.size > 0
        ? allAuditedPds.filter(pd => touchedIds.has(pd.id))
        : [];
      if (!relevantPds.length) {
        relevantPds = allAuditedPds.filter(pd => Boolean(pd.hasImage || pd.splitAuditScore != null || dispatchedSplitOnPd));
      }
      if (relevantPds.length > 0) {
        let lastSplitPdIdx = -1;
        let lastSplitAuditIdx = -1;
        runDispatches.forEach((d, idx) => {
          if (d.stage === 'split' && d.subStage !== 'auto_split' && d.status === 'completed') lastSplitPdIdx = idx;
          if (d.stage === 'scoring' && d.subStage === 'split_audit' && d.status === 'completed') lastSplitAuditIdx = idx;
        });
        if (lastSplitPdIdx >= 0 && lastSplitPdIdx > lastSplitAuditIdx) {
          return {
            okToComplete: false,
            reason: 'A part_design split worker ran without a subsequent fresh split_audit scoring verification. Dispatch a fresh `scoring` worker targeting the part_design node(s) first.',
          };
        }
        const unpassedSplits = relevantPds.filter(pd => pd.hasImage && !pd.splitAuditPassed);
        if (unpassedSplits.length > 0) {
          const details = unpassedSplits
            .map(pd => `${pd.id}[${pd.partName}]=${pd.splitAuditScore ?? 'unaudited'}% < >=${pd.splitThreshold}%${pd.bomOverGrouped ? ' [BOM_OVER_GROUPED]' : ''}`)
            .join('; ');
          return {
            okToComplete: false,
            reason: `Split structural audit threshold not yet met on disk (${details}).`,
          };
        }
      }
    }

    // 1.5 Verify Multi-View Alignment Audits on audited `part_views` / `balance_views` nodes when views workflow is in scope
    const msgMentionsViewsAudit = /(多视图|正交|视图|对齐|镜像|六视图|四视图|view|ortho|align|mirror|hull)/i.test(msgText);
    const dispatchedViews = runDispatches.some(d => d.stage === 'views' && d.status === 'completed');
    const allAuditedViews = (graphSummary.nodes || []).filter(
      n => (n.type === 'part_views' || n.type === 'balance_views') && n.enableViewsAudit && !n.confirmed
    );
    const shouldVerifyViews = Boolean(
      allAuditedViews.length > 0 && (
        intentStage === 'views' ||
        dispatchedViews ||
        (!scoreOnly && msgMentionsViewsAudit && intentStage !== 'clay' && intentStage !== 'uv_coloring' && intentStage !== 'split') ||
        (intentStage === 'scoring' && wantsPass && allAuditedViews.some(v => touchedIds.has(v.id))) ||
        (!intentStage && ['views', 'scoring'].includes(graphSummary.nextStage) && graphSummary.nextSubStage !== 'split_audit' && allAuditedViews.some(vn => vn.filledViews >= vn.expectedViews && !vn.viewsAuditPassed))
      )
    );
    if (shouldVerifyViews) {
      let relevantViews = touchedIds.size > 0
        ? allAuditedViews.filter(vn => touchedIds.has(vn.id))
        : [];
      if (!relevantViews.length) {
        relevantViews = allAuditedViews.filter(vn => vn.filledViews >= vn.expectedViews || vn.viewsAuditScore != null || dispatchedViews);
      }
      if (relevantViews.length > 0) {
        let lastViewsIdx = -1;
        let lastViewsAuditIdx = -1;
        runDispatches.forEach((d, idx) => {
          if (d.stage === 'views' && d.status === 'completed') lastViewsIdx = idx;
          if (d.stage === 'scoring' && d.subStage === 'views_audit' && d.status === 'completed') lastViewsAuditIdx = idx;
        });
        if (lastViewsIdx >= 0 && lastViewsIdx > lastViewsAuditIdx) {
          return {
            okToComplete: false,
            reason: 'A views worker ran without a subsequent fresh views_audit scoring verification. Dispatch a fresh `scoring` worker targeting the views node(s) first.',
          };
        }
        const incomplete = relevantViews.find(vn => vn.frontPhase !== 'off' && vn.filledViews < vn.expectedViews &&
          (touchedIds.has(vn.id) || vn.filledViews > 0));
        if (incomplete && intentStage !== 'scoring') {
          const next = incomplete.frontPhase === 'audit' ? 'scoring' : 'views';
          return {okToComplete:false, reason:`${incomplete.id}: frontPhase=${incomplete.frontPhase}, ${incomplete.filledViews}/${incomplete.expectedViews}. Dispatch ${next} for this node; the whole set is not complete.`};
        }
        const unpassedViews = relevantViews.filter(vn => vn.filledViews >= vn.expectedViews && !vn.viewsAuditPassed);
        if (unpassedViews.length > 0) {
          const details = unpassedViews
            .map(vn => `${vn.id}[${vn.partName}]=${vn.viewsAuditScore ?? 'unaudited'}%(quant=${vn.viewsAuditQuantScore ?? '--'}%) < >=${vn.viewsThreshold}%${vn.viewsRepairViews?.length ? ` repairViews=[${vn.viewsRepairViews.join(',')}]` : ''}`)
            .join('; ');
          return {
            okToComplete: false,
            reason: `Multi-view alignment audit threshold not yet met on disk (${details}).`,
          };
        }
      }
    }

    // 2. Verify 3D model_scorer thresholds when 3D modeling/scoring is in scope
    const auditTargets = graphSummary.nodes.filter(n => ['part_design', 'part_views', 'balance_views'].includes(n.type) && touchedIds.has(n.id));
    if (intentStage === 'scoring' && wantsPass) {
      const missing = graphSummary.nodes.find(n => touchedIds.has(n.id) && !n.confirmed && (
        (n.type === 'part_design' && (!n.hasImage || !n.splitAuditPassed)) ||
        (['part_views', 'balance_views'].includes(n.type) && (n.filledViews < n.expectedViews || !n.viewsAuditPassed))));
      if (missing) return {okToComplete: false, reason: `Missing or failed audit for requested node ${missing.id}.`};
    }
    const requiresModelPass = intentStage === 'scoring' && wantsPass && (!touchedIds.size || auditTargets.length !== touchedIds.size);
    const noScorer = {okToComplete: false, reason: 'No matching model_scorer found on disk to verify the requested threshold.'};
    if (!graphSummary.counts?.scorersTotal) {
      return requiresModelPass ? noScorer : {okToComplete: true, reason: ''};
    }
    const msgMentionsQuality = /(白模|上色|材质|建模|打分|评分|阈值|达标|闭环|迭代|clay|color|uv|pbr|score|threshold|pass|goal|loop)/i.test(msgText);
    const dispatchedModeling = runDispatches.some(d => d.stage === 'clay' || d.stage === 'uv_coloring');
    const shouldVerifyScorers = Boolean(
      requiresModelPass ||
      intentStage === 'clay' ||
      intentStage === 'uv_coloring' ||
      dispatchedModeling ||
      (msgMentionsQuality && intentStage !== 'split' && intentStage !== 'views' && intentStage !== 'scoring') ||
      (!intentStage && ['clay', 'uv_coloring', 'scoring'].includes(graphSummary.nextStage) && graphSummary.nextSubStage !== 'split_audit' && graphSummary.nextSubStage !== 'views_audit')
    );
    if (!shouldVerifyScorers) {
      return {okToComplete: true, reason: ''};
    }

    const allScorers = (graphSummary.nodes || []).filter(n => n.type === 'model_scorer');
    if (!allScorers.length) return requiresModelPass ? noScorer : {okToComplete: true, reason: ''};

    let relevantScorers = touchedIds.size > 0
      ? allScorers.filter(sc => touchedIds.has(sc.id) || (sc.upstreamModelId && touchedIds.has(sc.upstreamModelId)))
      : [];
    if (requiresModelPass && targetNodeIds.some(id => !auditTargets.some(n => n.id === id) &&
        !relevantScorers.some(sc => sc.id === id || sc.upstreamModelId === id))) return noScorer;
    if (!relevantScorers.length) {
      relevantScorers = allScorers.filter(sc => {
        if (!sc.upstreamModelId) return false;
        const mn = (graphSummary.nodes || []).find(n => n.id === sc.upstreamModelId);
        return Boolean((mn && mn.candidateCount > 0) || sc.currentScore != null || dispatchedModeling);
      });
    }
    if (!relevantScorers.length) return requiresModelPass ? noScorer : {okToComplete: true, reason: ''};

    let lastModelIdx = -1;
    let lastScoreIdx = -1;
    runDispatches.forEach((d, idx) => {
      if ((d.stage === 'clay' || d.stage === 'uv_coloring') && d.status === 'completed') lastModelIdx = idx;
      if (d.stage === 'scoring' && d.subStage !== 'split_audit' && d.subStage !== 'views_audit' && d.status === 'completed') lastScoreIdx = idx;
    });
    if (lastModelIdx >= 0 && lastModelIdx > lastScoreIdx) {
      return {
        okToComplete: false,
        reason: 'A modeling/coloring worker ran without a subsequent fresh scoring verification. Dispatch a fresh `scoring` worker first.',
      };
    }

    const unpassed = relevantScorers.filter(sc => !sc.passed);
    if (unpassed.length > 0) {
      const details = unpassed
        .map(sc => `${sc.id}[${sc.activeStage}]=${sc.currentScore ?? 'unscored'}%, target >=${sc.effectiveThreshold}%${sc.auditVerdict === false ? ' [visual veto]' : sc.auditRequired && sc.auditVerdict == null ? ' [visual review pending]' : ''}`)
        .join('; ');
      return {
        okToComplete: false,
        reason: `Scorer threshold not yet met on disk (${details}).`,
      };
    }
    return {okToComplete: true, reason: ''};
  }

  async function executeMaster({
    intentStage = null,
    targetNodeIds = null,
    userMessage = '',
    forceNewSession = false,
    locale = 'zh-CN',
    model = '',
    effort = '',
    goalMode = false,
    maxGoalRounds = 8,
    freshWorkers = true,
  }, active) {
    if (!active?.path || !fsSync.existsSync(active.path)) {
      const err = Error(
        locale === 'en'
          ? 'No saved active project on disk.'
          : '当前项目尚未保存到磁盘，请稍候或先保存后再运行。'
      );
      err.statusCode = 400;
      throw err;
    }

    const validIntent = AGY_STAGE_IDS.includes(intentStage) ? intentStage : null;
    const validTargets = Array.isArray(targetNodeIds) ? targetNodeIds.filter(Boolean) : [];
    const trimmedMsg = String(userMessage || '').trim();
    const isGoal = Boolean(goalMode);
    const clampedMaxRounds = isGoal ? Math.max(1, Math.min(20, Math.round(Number(maxGoalRounds) || 8))) : 1;
    const isFreshWorkers = freshWorkers !== false;

    if (forceNewSession) {
      masterSession = defaultEmptyStageSession('master');
    }

    masterSession.status = 'running';
    masterSession.lastError = '';
    masterSession.targetNodeIds = validTargets;
    masterSession.lastRunAt = new Date().toISOString();

    const intentLabel = validIntent
      ? (locale === 'en'
          ? (AGY_SESSION_STAGES.find(s => s.id === validIntent)?.en || validIntent)
          : (AGY_SESSION_STAGES.find(s => s.id === validIntent)?.zh || validIntent))
      : '';
    appendSessionLog('master', {
      kind: 'user',
      text: trimmedMsg
        || (intentLabel
          ? (locale === 'en' ? `Dispatch [${intentLabel}]${validTargets.length ? ` (${validTargets.length} node(s))` : ''}` : `请调度「${intentLabel}」制作资源${validTargets.length ? `（目标 ${validTargets.length} 个节点）` : ''}`)
          : (locale === 'en' ? 'Analyze canvas & advance pipeline automatically' : '智能分析当前画布进度并推进下一步')),
    });

    // The persisted UI history rolls over at 50; verification needs every dispatch in this run.
    const allRunDispatches = [];
    Object.assign(masterRun, {
      evidence: allRunDispatches,
      goalMode: isGoal,
      goalRound: 0,
      maxGoalRounds: clampedMaxRounds,
      freshWorkers: isFreshWorkers,
    });
    broadcastEvent('session-state', {stage: 'master', session: masterSession});

    const projectDir = loadedProjectDir || path.dirname(active.path);
    let goalRoundsRan = 0;
    let goalStatus = isGoal ? 'running' : 'single_turn';
    let previousRoundFeedback = '';

    try {
      const sysCfg = await readSystemSettings();
      masterRun.imageSettings = imageSettings(sysCfg);
      masterRun.limits = schedulerSettings(sysCfg);
      const {model: effModel, effort: effEffort} = resolveEffectiveAgyModelConfig(sysCfg, 'master', {model, effort});
      masterSession.lastModel = effModel;
      masterSession.lastEffort = effEffort;
      const autoApprove = sysCfg.agyAutoApprove !== false;
      const timeoutSec = Number.isFinite(Number(sysCfg.agyTimeoutSec)) ? Number(sysCfg.agyTimeoutSec) : 0;

      for (let round = 1; round <= clampedMaxRounds; round++) {
        assertRunCurrent(masterRun);
        masterSession.lastResponse = '';
        const dispatchesBeforeRound = allRunDispatches.length;
        masterRun.goalRound = round;
        goalRoundsRan = round;

        if (isGoal) {
          appendSessionLog('master', {
            kind: 'system',
            text: locale === 'en'
              ? `🎯 Goal Mode · Round ${round}/${clampedMaxRounds}${isFreshWorkers ? ' (Fresh clean workers enabled)' : ''}`
              : `🎯 Goal 闭环模式 · 第 ${round}/${clampedMaxRounds} 轮${isFreshWorkers ? '（建模/打分均开启纯净新会话）' : ''}`,
          });
          broadcastEvent('goal-round', {
            round,
            maxGoalRounds: clampedMaxRounds,
            goalStatus: 'running',
            freshWorkers: isFreshWorkers,
          });
        }

        const inputsDir = path.join(projectDir, 'work', 'graph_inputs');
        await exportInputsForProject(active.path, inputsDir);

        const latestProj = (await unpackProject(await fs.readFile(active.path))).project;
        const prompt = buildMasterSessionPrompt({
          appRoot,
          project: latestProj,
          projectPath: active.path,
          projectDir,
          serverOrigin: typeof getServerOrigin === 'function' ? getServerOrigin() : '',
          intentStage: validIntent,
          targetNodeIds: validTargets,
          userMessage: trimmedMsg,
          sessionsSnapshot: sessions,
          locale,
          goalMode: isGoal,
          goalRound: round,
          maxGoalRounds: clampedMaxRounds,
          freshWorkers: isFreshWorkers,
          previousRoundFeedback,
          imageProvider: masterRun.imageSettings.imageProvider,
          scheduled: masterRun.limits.enabled,
        });
        masterSession.lastPrompt = trimText(prompt);

        const turn = await runSingleAgyTurn({
          stageId: 'master',
          projectDir,
          prompt,
          convId: masterSession.conversationId,
          locale,
          model: effModel,
          effort: effEffort,
          autoApprove,
          timeoutSec,
          extraEnv: {MORPHOGEM_FRESH_WORKERS: isFreshWorkers ? '1' : '0'},
        });

        masterSession.turnCount += 1;
        await sessionMgr?.syncActiveFromDiskIfChanged?.({broadcast: true});

        if (masterRun.imageError) {
          goalStatus = 'waiting_user';
          masterSession.lastResponse = masterRun.imageError;
          appendSessionLog('master', {kind:'error', text:masterRun.imageError});
          break;
        }
        if (!isGoal) {
          goalStatus = 'single_turn';
          break;
        }

        const roundSummary = await readGraphSummaryForPath(active.path);
        assertRunCurrent(masterRun);
        const respText = turn.response;
        const roundDispatches = allRunDispatches.slice(dispatchesBeforeRound);

        if (respText.includes(GOAL_WAITING_USER_MARKER)) {
          goalStatus = 'waiting_user';
          appendSessionLog('master', {
            kind: 'system',
            text: locale === 'en'
              ? '⏸ Goal Mode paused: waiting for user input or canvas part confirmation.'
              : '⏸ Goal 模式已暂停：等待用户输入或画布确认定稿。',
          });
          break;
        }

        if (respText.includes(GOAL_COMPLETE_MARKER)) {
          const check = evaluateGoalGroundTruth(roundSummary, allRunDispatches, {
            intentStage: validIntent,
            targetNodeIds: validTargets,
            userMessage: trimmedMsg,
          });
          if (check.okToComplete) {
            goalStatus = 'completed';
            appendSessionLog('master', {
              kind: 'system',
              text: locale === 'en'
                ? `✅ Goal Mode completed in ${round} round(s) (verified against .mgem ground truth).`
                : `✅ Goal 模式已在第 ${round} 轮达标完成（已通过 .mgem 磁盘真值核验）。`,
            });
            break;
          }
          const warnText = locale === 'en'
            ? `⚠️ Ground-Truth Guard rejected premature completion on Round ${round}: ${check.reason}`
            : `⚠️ 磁盘真值核验未通过（第 ${round} 轮不可提前结束）：${check.reason}`;
          appendSessionLog('master', {kind: 'system', text: warnText});
          if (round < clampedMaxRounds) {
            previousRoundFeedback = buildGoalRoundFeedback(round, clampedMaxRounds, roundSummary, roundDispatches, check.reason, locale);
            continue;
          }
          goalStatus = 'max_rounds';
          break;
        }

        if (
          roundDispatches.length === 0 &&
          (roundSummary?.awaitConfirm || (roundSummary?.counts?.sourceReady === 0 && roundSummary?.counts?.modelsWithMesh === 0))
        ) {
          goalStatus = 'waiting_user';
          appendSessionLog('master', {
            kind: 'system',
            text: locale === 'en'
              ? '⏸ Goal Mode paused: canvas requires source image or split confirmation first.'
              : '⏸ Goal 模式已暂停：画布需先上传原画或确认拆件定稿后再继续。',
          });
          break;
        }

        if (round < clampedMaxRounds) {
          previousRoundFeedback = buildGoalRoundFeedback(round, clampedMaxRounds, roundSummary, roundDispatches, '', locale);
        } else {
          goalStatus = 'max_rounds';
          appendSessionLog('master', {
            kind: 'system',
            text: locale === 'en'
              ? `⏹ Goal Mode reached max rounds (${clampedMaxRounds}).`
              : `⏹ Goal 模式已达到最大轮次上限（${clampedMaxRounds} 轮）。`,
          });
        }
      }

      masterSession.status = 'completed';
      const graphSummary = await readGraphSummaryForPath(active.path);
      if (isGoal) {
        masterRun.goalMode = false;
        broadcastEvent('goal-round', {
          round: goalRoundsRan,
          maxGoalRounds: clampedMaxRounds,
          goalStatus,
          freshWorkers: isFreshWorkers,
        });
      }
      await persistSessions();
      broadcastEvent('run-complete', {
        stage: 'master',
        session: masterSession,
        dispatches,
        graphSummary,
        goalMode: isGoal,
        goalRoundsRan,
        goalStatus,
      });
      return {
        ok: true,
        stage: 'master',
        session: masterSession,
        dispatches,
        graphSummary,
        goalMode: isGoal,
        goalRoundsRan,
        goalStatus,
      };
    } catch (err) {
      const isAbort = err?.code === 'AGY_ABORTED';
      masterSession.status = isAbort ? 'aborted' : 'error';
      masterSession.lastError = String(err?.message || err);
      appendSessionLog('master', {kind: 'error', text: masterSession.lastError});
      if (isGoal) {
        masterRun.goalMode = false;
        broadcastEvent('goal-round', {
          round: goalRoundsRan,
          maxGoalRounds: clampedMaxRounds,
          goalStatus: isAbort ? 'aborted' : 'error',
          freshWorkers: isFreshWorkers,
        });
      }
      if (!workerRun && masterRun.key === projectKey(sessionMgr?.getState?.()?.active) && sessionMgr?.getState?.()?.request?.status === 'running') {
        await sessionMgr?.finishInternalStageRun?.({ok: false, error: masterSession.lastError}).catch(() => {});
      }
      await persistSessions().catch(() => {});
      broadcastEvent('run-error', {
        stage: 'master',
        code: err?.code || 'AGY_MASTER_ERROR',
        error: masterSession.lastError,
        session: masterSession,
      });
      throw err;
    }
  }

  async function executeStage({
    stage = null,
    targetNodeIds = null,
    userMessage = '',
    forceNewSession = false,
    reuseSession = false,
    freshSession = null,
    locale = 'zh-CN',
    model = '',
    effort = '',
    skipAgyAuditForLocalScore = false,
    dispatchedBy = 'direct',
  }, active) {
    const withinLoop = workerRun.loopMode;
    assertRunCurrent(workerRun);
    if (!active?.path || !fsSync.existsSync(active.path)) {
      const err = Error(
        locale === 'en'
          ? 'No saved active project on disk.'
          : '当前项目尚未保存到磁盘，请稍候或先保存后再运行。'
      );
      err.statusCode = 400;
      throw err;
    }

    const original = await fs.readFile(active.path);
    const snapshot = await unpackProject(original);
    const project = structuredClone(snapshot.project);
    const g = ensureNodeGraph(project);
    const explicitStage = AGY_STAGE_IDS.includes(stage) ? stage : null;
    const selection = selectAgyStageExecution(g, targetNodeIds, explicitStage);
    const activeStage = explicitStage || selection.stage;
    const chosenTargetIds = selection.targets.map(t => t.id);
    const lockInfo = computeLockedNodesForStage(g, activeStage, chosenTargetIds.length ? chosenTargetIds : targetNodeIds);
    const projectDir = active.directory || path.dirname(active.path);

    const sysCfg = await readSystemSettings();
    const provider = masterRun?.imageSettings ?? imageSettings(sysCfg);
    const limits = masterRun?.limits ?? schedulerSettings(sysCfg);
    const scheduled = limits.enabled && !isolatedBranch && !withinLoop;
    const batchIds = [...new Set(chosenTargetIds)];
    const targets = batchIds.map(id=>getNode(g,id));
    const allModels = targets.every(n=>n?.type==='blender_model' && n.params.stage!=='clay_assembly');
    const allScorers = targets.every(n=>n?.type==='model_scorer');
    const reviewBatch = activeStage==='scoring' && !skipAgyAuditForLocalScore && (allScorers ||
      targets.every(n=>n?.type==='part_design') || targets.every(n=>['balance_views','part_views'].includes(n?.type)));
    // A conversational follow-up without explicit targets is not permission to
    // rebuild every mesh. Batch production is scoped by the request or Goal.
    const batchProduction = masterRun?.goalMode || targetNodeIds?.length > 1 || !userMessage.trim();
    const branchBatch = scheduled && batchIds.length > 1 && (reviewBatch ||
      (batchProduction && ['clay','uv_coloring'].includes(activeStage) && allModels && selection.subStage !== 'clay_assembly'));
    const imageJob = activeStage === 'views' || (activeStage === 'split' && selection.subStage === 'part_design');
    const codex = imageJob && provider.imageProvider === 'codexcli';
    let direct = codex || (imageJob && provider.imageProvider === 'banana');
    const hybrid = imageJob && provider.imageProvider === 'agy-flow';
    const waves = scheduled && imageJob && !direct && canScheduleImages(g,batchIds);
    // A bare direct re-run supplies no task. Look back through interrupted
    // attempts of this exact scope only. The actual image hashes are checked later.
    let resumedFrom = null;
    if (waves && limits.resume && dispatchedBy === 'direct' && !userMessage.trim()) {
      const requested = JSON.stringify([...batchIds].sort());
      const selectedModel = resolveEffectiveAgyModelConfig(sysCfg,activeStage,{model,effort}).model;
      for (const prior of [...dispatches].reverse()) {
        if (prior.stage !== activeStage) continue;
        if (!['error','aborted'].includes(prior.status) || prior.model !== selectedModel ||
            JSON.stringify([...(prior.targetNodeIds || [])].sort()) !== requested) break;
        if (prior.taskBrief?.trim()) {
          userMessage = prior.taskBrief;
          resumedFrom = prior.id;
          break;
        }
      }
    }
    if (imageJob && !direct && !hybrid && provider.imageProvider !== 'agy') throw Error('Unknown image provider / 生图来源无效');
    if (masterRun?.imageError) throw conflict(masterRun.imageError);
    if ((direct || hybrid) && targetNodeIds?.length && chosenTargetIds.some(id => !targetNodeIds.includes(id))) {
      throw Error('Invalid image targets / 无效生图目标，已阻止扩大生成范围');
    }
    // Never let the generator's explanation or a previous review bias a formal audit.
    const effectiveForceNew = waves || branchBatch || direct || activeStage === 'scoring' || (reuseSession !== true && Boolean(
          forceNewSession === true ||
          freshSession === true ||
          withinLoop === true ||
          (dispatchedBy === 'master' && freshSession !== false)
        ));

    if (effectiveForceNew) {
      const prevTurnCount = (dispatchedBy === 'master' || withinLoop)
        ? (sessions[activeStage]?.turnCount || 0)
        : 0;
      sessions[activeStage] = {
        ...defaultEmptyStageSession(activeStage),
        turnCount: prevTurnCount,
      };
    }
    const sess = sessions[activeStage];
    const startedMs = Date.now();
    const isSplitAuditScoring = activeStage === 'scoring' && (
      selection.subStage === 'split_audit' ||
      (lockInfo.targetNodeIds.length > 0 && lockInfo.targetNodeIds.every(id => getNode(g, id)?.type === 'part_design'))
    );
    const isViewsAuditScoring = activeStage === 'scoring' && !isSplitAuditScoring && (
      selection.subStage === 'views_audit' ||
      (lockInfo.targetNodeIds.length > 0 && lockInfo.targetNodeIds.every(id => ['part_views', 'balance_views'].includes(getNode(g, id)?.type)))
    );
    const dispatchId = `dsp_${crypto.randomUUID().slice(0, 8)}`;
    const dispatchRec = {
      id: dispatchId,
      stage: activeStage,
      subStage: isSplitAuditScoring ? 'split_audit' : isViewsAuditScoring ? 'views_audit' : (selection.subStage || activeStage),
      taskBrief: String(userMessage || '').trim(),
      resumedFrom,
      targetNodeIds: lockInfo.targetNodeIds,
      dispatchedBy: String(dispatchedBy || 'direct'),
      freshSession: effectiveForceNew,
      goalRound: masterRun?.goalMode ? masterRun.goalRound : null,
      status: 'running',
      startedAt: new Date().toISOString(),
      finishedAt: null,
      durationMs: null,
      model: '',
      effort: '',
      conversationId: sess.conversationId || '',
      summary: '',
      scoreResults: null,
      error: '',
      logs: [],
    };
    assertRunCurrent(workerRun);
    dispatches.push(dispatchRec);
    masterRun?.evidence?.push(dispatchRec);
    if (dispatches.length > MAX_DISPATCH_HISTORY) {
      dispatches = dispatches.slice(-MAX_DISPATCH_HISTORY);
    }
    syncMasterDispatchCard(dispatchRec);

    sess.status = 'running';
    sess.lastResponse = '';
    sess.lastError = '';
    sess.targetNodeIds = lockInfo.targetNodeIds;
    sess.lastRunAt = dispatchRec.startedAt;
    appendSessionLog(activeStage, {
      kind: 'system',
      text: codex ? 'Codex CLI · 1:1' : direct ? `BananaWebMCP / Flow · ${provider.bananaResolution} · ${locale === 'en' ? 'max credits per image' : '每张报价上限'}: ${provider.bananaMaxCredits}` : locale === 'en'
        ? `Dispatched [${activeStage}]${effectiveForceNew ? ' [FRESH SESSION]' : ''} worker (${lockInfo.targetNodeIds.length} target node(s))...`
        : `已派发「${AGY_SESSION_STAGES.find(s => s.id === activeStage)?.zh || activeStage}」${effectiveForceNew ? '【纯净新会话】' : ''}子会话（目标 ${lockInfo.targetNodeIds.length} 个节点）…`,
    });

    workerRun.stage = activeStage;
    workerRun.dispatchId = dispatchId;
    try {
      await sessionMgr?.beginInternalStageRun?.({
        stage: activeStage,
        targetNodeIds: lockInfo.targetNodeIds,
        lockedNodeIds: lockInfo.lockedNodeIds,
        locale,
        progress: codex ? 'Codex CLI' : direct ? 'BananaWebMCP · Flow' : locale === 'en'
          ? `[${activeStage}] Worker exporting inputs & running agy CLI...`
          : `[${activeStage}] 子会话正在导出工程输入并连接 agy CLI…`,
      });
      assertRunCurrent(workerRun);
      broadcastEvent('dispatch-start', {stage: activeStage, dispatchId, dispatch: dispatchRec});
      broadcastEvent('session-state', {stage: activeStage, dispatchId, session: sess});
      const inputsDir = path.join(projectDir, 'work', 'graph_inputs');
      const exportStart = performance.now();
      const exportedInputs = branchBatch ? null : await useSlot('local', () => exportInputsForProject(active.path, inputsDir, {
        snapshot: {project, files: snapshot.files}, styleTargets: activeStage === 'views' ? lockInfo.targetNodeIds : [],
      }));
      const timings = dispatchRec.timings = {exportMs: Math.round(performance.now() - exportStart)};
      assertRunCurrent(workerRun);

      async function prepareBoards(nodes, kind, prepare) {
        const start = performance.now();
        try {
          return await prepareAuditBatch(nodes, async id => {
            const nodeStart = performance.now();
            sessionMgr?.updateInternalProgress?.(locale === 'en' ? `Preparing ${kind} audit board for ${id}...` : `正在生成${kind === 'split' ? '拆分件结构' : '多视图对齐'}诊断板 (${id})…`);
            const dir = path.join(projectDir, 'work', `${kind}_audit_${id}`);
            const result = await useSlot('local', () => prepare(active.path, id, dir, {snapshot}));
            assertRunCurrent(workerRun);
            if (result.cacheHit) timings.auditCacheHits = (timings.auditCacheHits || 0) + 1;
            const quant = result.quantScore == null ? '' : `Quant=${result.quantScore}% `;
            appendSessionLog(activeStage, {kind: 'system', text: `Prepared ${kind} audit [${id}]: ${quant}(threshold >= ${result.threshold}%) · ${Math.round(performance.now() - nodeStart)} ms`});
            return result;
          }, () => assertRunCurrent(workerRun), limits.enabled ? limits.local : 1);
        } finally {
          timings.auditPrepMs = Math.round(performance.now() - start);
        }
      }

      let scoreResults = null;
      let splitAuditInputs = null;
      let viewsAuditInputs = null;
      const batchRun = workerRun;
      const check = () => assertRunCurrent(batchRun);
      const progress = text => {
        check();
        appendSessionLog(activeStage,{kind:'system',text});
        sessionMgr?.updateInternalProgress?.(text);
        broadcastEvent('session-state',{stage:activeStage,dispatchId,session:sess});
      };
      if (resumedFrom) progress(`${locale==='en'?'Resuming task':'沿用上次任务'} ${resumedFrom}`);
      const retryWatch = label => ({
        retryLogPath:path.join(os.tmpdir(),`mg-image-${crypto.randomUUID()}.log`),
        onRetryGrace:()=>{
          if (!batchRun.aborted) progress(`${label} · ${locale==='en'?'agy is retrying a timed-out generation; allowing 11 extra minutes once':'agy 生图请求超时，正在内部重试；仅本次延长 11 分钟，不重复派发'}`);
        },
      });
      if (branchBatch) {
        const resources = {local:resourceGate(limits.local),blender:resourceGate(limits.blender),audit:resourceGate(limits.audit)};
        const limit = reviewBatch ? Math.max(limits.audit, allScorers ? limits.blender : limits.local) : limits.blender;
        const start = performance.now();
        sess.lastModel = dispatchRec.model = resolveEffectiveAgyModelConfig(sysCfg, activeStage, {model,effort}).model;
        const out = await runBranchWorkspaces({original,projectPath:active.path,projectDir,dispatchId,stage:activeStage,
          ids:batchIds,limit,resume:limits.resume,assertCurrent:check,progress,
          cacheContext:JSON.stringify([userMessage,dispatchRec.model,effort,locale]),
          runChild:async ({id,directory,path:branchPath}) => {
            check();
            const branch = {id:project.id,directory,path:branchPath};
            const manager = createAgySessionManager({appRoot, isolatedBranch:true, slots:resources, imageIdleMs,
              sessionMgr:{getState:()=>({active:branch}),updateInternalProgress:text=>{if(!batchRun.aborted) sessionMgr?.updateInternalProgress?.(`${id}: ${text}`);}}});
            batchRun.managers.add(manager);
            try {
              progress(`${activeStage} · ${id} · ${locale==='en'?'isolated branch':'独立分支'}`);
              return await manager.runStageSession({stage:activeStage,targetNodeIds:[id],forceNewSession:true,locale,model,effort,
                userMessage:`Only modify the target in this private branch.mgem. Do not access other project files. ${userMessage}`});
            } finally {manager.close();batchRun.managers.delete(manager);}
          }});
        timings.branchMs = Math.round(performance.now()-start);
        dispatchRec.batch = {limit,completed:out.completedIds};
        sess.lastResponse = trimText(out.summary);
        scoreResults = out.scoreResults;
      } else if (activeStage === 'scoring' && isSplitAuditScoring) {
        const pdNodes = lockInfo.targetNodeIds
          .map(tid => getNode(g, tid))
          .filter(n => n?.type === 'part_design');
        const poolPds = pdNodes.length ? pdNodes : g.nodes.filter(n => n.type === 'part_design' && n.data?.image?.sha256);
        const readyPds = poolPds.filter(n => Boolean(n.data?.image?.sha256));
        if (!readyPds.length) {
          throw Error(
            locale === 'en'
              ? 'No split candidate image found on target part_design node. Complete Part Split (`split`) first.'
              : '目标拆分件节点尚未生成候选设计图，请先派发「拆分图」生成 v1 后再做拆分结构打分。'
          );
        }
        splitAuditInputs = await prepareBoards(readyPds, 'split', prepareSplitAuditForNode);
      } else if (activeStage === 'scoring' && isViewsAuditScoring) {
        const vnNodes = lockInfo.targetNodeIds
          .map(tid => getNode(g, tid))
          .filter(n => n?.type === 'part_views' || n?.type === 'balance_views');
        const poolVns = vnNodes.length ? vnNodes : g.nodes.filter(n => ['part_views','balance_views'].includes(n.type));
        const readyVns = poolVns.filter(n => ['audit','repair'].includes(frontPhase(g,n)) ||
          getViewKeysForNode(n).every(k => n.data?.views?.[k]?.sha256));
        if (!readyVns.length) {
          throw Error(
            locale === 'en'
              ? 'Target multi-view node has not generated all orthographic views yet. Complete Multi-Views (`views`) first.'
              : '目标多视图节点尚未完整生成全部正交视角，请先派发「做视图」生成完整视图后再做结构对齐打分。'
          );
        }
        viewsAuditInputs = await prepareBoards(readyVns, 'views', prepareViewsAuditForNode);
      } else if (activeStage === 'scoring') {
        const scorerNodes = [];
        const seenSc = new Set();
        for (const tid of lockInfo.targetNodeIds) {
          const raw = getNode(g, tid);
          const sc = raw?.type === 'model_scorer'
            ? raw
            : raw?.type === 'blender_model'
              ? resolveDownstreamScorerNode(g, raw.id)
              : null;
          if (sc && !seenSc.has(sc.id)) {
            seenSc.add(sc.id);
            scorerNodes.push(sc);
          }
        }
        if (!scorerNodes.length) {
          for (const sc of g.nodes.filter(n => n.type === 'model_scorer')) {
            if (!seenSc.has(sc.id)) {
              seenSc.add(sc.id);
              scorerNodes.push(sc);
            }
          }
        }

        // A manual quantitative run can hand its packed board to a fresh reviewer.
        // Never reuse a completed verdict or a score for another input/threshold.
        const isFollowupWithExistingScores = Boolean(
          !skipAgyAuditForLocalScore &&
          scorerNodes.length > 0 &&
          scorerNodes.every(sc => {
            const up = resolveUpstreamMeshNode(g, sc.id);
            const pv = resolveUpstreamViewsNode(g, sc.id);
            const d = sc.data;
            return up && d?.auditRequired && !d.aiAudit && d.completedStamp === nodeInputStamp(g, sc.id) &&
              d.metrics?.view_scores && snapshot.files.has(d.boardImage?.path) && pv &&
              (!pv.params?.enableViewsAudit || pv.data.confirmed || viewsAuditPassed(pv, g)) &&
              scoreMatchesInputs(g, up, sc, up.params?.stage || 'clay');
          })
        );

        if (isFollowupWithExistingScores) {
          scoreResults = [];
          for (const sc of scorerNodes) {
            const d = sc.data;
            const dir = path.join(projectDir, 'work', `score_${sc.id}`, `render_${d.evaluatedStage}`);
            const board = path.join(dir, `${d.evaluatedStage}_audit_board.png`);
            await atomicWrite(board, snapshot.files.get(d.boardImage.path));
            scoreResults.push({scorerNodeId: sc.id, stage: d.evaluatedStage, score: d.currentScore,
              passed: d.passed === true && !d.quantRejected, metrics: d.metrics, defects: d.defects || [],
              surface_defects: d.surfaceDefects || [], board_path: board});
          }
          timings.pendingBoardsReused = scoreResults.length;
        } else {
          const readyScorers = scorerNodes.filter(sc => {
            const up = resolveUpstreamMeshNode(g, sc.id);
            return Array.isArray(up?.data?.candidates) && up.data.candidates.length > 0;
          });

          if (!readyScorers.length) {
            throw Error(
              locale === 'en'
                ? 'No 3D candidate FBX found upstream of model_scorer. Complete Clay / UV Coloring first.'
                : '打分节点上游尚未生成 3D 白模/上色 FBX，请先派发「做白模」或「上色展UV」完成建模。'
            );
          }

          scoreResults = [];
          const noBlenderMock = process.env.MORPHOGEM_NO_BLENDER === '1';
          // Each Blender score reads and rewrites the same .mgem; never parallelize these.
          const scoreStart = performance.now();
          for (const sc of readyScorers) {
            assertRunCurrent(workerRun);
            if (noBlenderMock) {
              const up = resolveUpstreamMeshNode(g, sc.id);
              const activeStageName = sc.data?.evaluatedStage || up?.params?.stage || 'clay';
              const effTarget = buildGraphStatusSummary(project).nodes.find(n => n.id === sc.id)?.effectiveThreshold;
              const curScore = sc.data?.currentScore ?? null;
              scoreResults.push({
                scorerNodeId: sc.id,
                stage: activeStageName,
                score: curScore,
                target_score: effTarget,
                passed: scorerPassed(sc, g),
                metrics: sc.data?.metrics || null,
                defects: sc.data?.defects || [],
                surface_defects: sc.data?.surfaceDefects || [],
                board_path: '',
                rendered_views: {},
              });
              appendSessionLog(activeStage, {
                kind: 'system',
                text: `Mock No-Blender Scorer [${sc.id} · ${activeStageName}]: ${curScore ?? '--'}% (target >= ${effTarget}%)`,
              });
              continue;
            }
            sessionMgr?.updateInternalProgress?.(
              locale === 'en'
                ? `Rendering & scoring ${sc.id} locally in Blender...`
                : `正在调用本机 Blender 渲染并定量打分 (${sc.id})…`
            );
            const workScoreDir = path.join(projectDir, 'work', `score_${sc.id}`);
            const resObj = await useSlot('blender', () => runScoreBlenderNode(active.path, sc.id, workScoreDir, active.path, {requireVisualAudit: !skipAgyAuditForLocalScore}));
            assertRunCurrent(workerRun);
            scoreResults.push({
              scorerNodeId: sc.id,
              stage: resObj.stage,
              score: resObj.score,
              target_score: resObj.target_score,
              passed: resObj.quantPassed,
              metrics: resObj.metrics,
              defects: resObj.defects || [],
              surface_defects: resObj.surface_defects || [],
              board_path: resObj.board_path || '',
              rendered_views: resObj.rendered_views || {},
            });
            appendSessionLog(activeStage, {
              kind: 'system',
              text: `Local Scorer [${sc.id} · ${resObj.stage}]: ${resObj.score}% (target >= ${resObj.target_score}%) -> ${resObj.quantPassed ? 'QUANT PASS' : 'NEEDS FIX'}`,
            });
          }
          timings.localScoreMs = Math.round(performance.now() - scoreStart);
          await sessionMgr?.syncActiveFromDiskIfChanged?.({broadcast: true});
        }

        assertRunCurrent(workerRun);
        const scoreSummary = await readGraphSummaryForPath(active.path);
        assertRunCurrent(workerRun);
        // The reviewer must see the raw quantitative outcome, not a failure caused by its own pending verdict.
        refreshScoreResults(scoreResults, scoreSummary, {beforeAudit: !skipAgyAuditForLocalScore});
        if (skipAgyAuditForLocalScore) {
          sess.status = 'completed';
          sess.lastResponse = scoreResults
            .map(r => `[${r.scorerNodeId}] ${r.stage}: ${r.score}% (${r.passed ? 'PASS' : 'FAIL'})`)
            .join('\n');
          dispatchRec.status = 'completed';
          dispatchRec.finishedAt = new Date().toISOString();
          dispatchRec.durationMs = Math.max(0, Date.now() - startedMs);
          dispatchRec.summary = sess.lastResponse;
          dispatchRec.scoreResults = scoreResults;
          dispatchRec.logs = Array.isArray(sess.logs) ? sess.logs.slice(-60).map(l => ({...l})) : [];
          syncMasterDispatchCard(dispatchRec);
          await persistSessions();
          await sessionMgr?.finishInternalStageRun?.({ok: true});
          const graphSummary = await readGraphSummaryForPath(active.path);
          broadcastEvent('dispatch-complete', {stage: activeStage, dispatchId, dispatch: dispatchRec});
          broadcastEvent('run-complete', {stage: activeStage, dispatchId, session: sess, scoreResults, graphSummary});
          return {ok: true, dispatchId, stage: activeStage, freshSession: effectiveForceNew, durationMs: dispatchRec.durationMs, session: sess, summary: sess.lastResponse, scoreResults, graphSummary};
        }
      }

      const runDirect = async () => {
        // Do not replay a possibly billed request on failure.
        const label = codex ? 'Codex CLI' : 'BananaWebMCP';
        const run = workerRun;
        const controller = run.directImageController = new AbortController();
        sess.lastModel = dispatchRec.model = codex ? label : 'BananaWebMCP / Flow';
        sess.lastPrompt = trimText(userMessage);
        const start = performance.now();
        const output = await runDirectGeneration({settings:codex ? provider : {...provider,imageProvider:'banana'}, resume:limits.resume, projectPath:active.path, original, graph:g,
          manifest:exportedInputs, stage:activeStage, ids:chosenTargetIds, task:userMessage, dispatchId,
          signal:controller.signal, assertCurrent:() => assertRunCurrent(run), connect:bananaConnect, codexGenerate,
          progress: text => {
            assertRunCurrent(run);
            const message = `${label} · ${text}`;
            appendSessionLog(activeStage,{kind:'system',text:message});
            sessionMgr?.updateInternalProgress?.(message);
            broadcastEvent('session-state',{stage:activeStage,dispatchId,session:sess});
          },
        });
        timings[codex ? 'codexMs' : 'bananaMs'] = Math.round(performance.now() - start);
        sess.lastResponse = locale === 'en'
          ? `${label} registered ${output.count} image(s): ${output.nodes.join(', ')}. Dispatch independent scoring next.`
          : `${label} 已生成并写回 ${output.count} 张图：${output.nodes.join('、')}。请继续独立评分。`;
        appendSessionLog(activeStage,{kind:'system',text:sess.lastResponse});
      };
      const reduceCapacity = () => {
        const limit = capacity.reduce(limits);
        if (limits.enabled && limits.adaptive) progress(`503 · ${locale==='en'?'Image limit for 15 minutes':'未来 15 分钟生图并发上限'}: ${limit}`);
      };
      if (waves) {
        const {model:effModel,effort:effEffort}=resolveEffectiveAgyModelConfig(sysCfg,activeStage,{model,effort});
        sess.lastModel=dispatchRec.model=effModel;
        sess.lastEffort=dispatchRec.effort=effEffort;
        const imageLimit=capacity.limit(limits);
        const started=performance.now();
        try {
          const out=await runViewWaves({graph:g, ids:batchIds, stage:activeStage, projectDir, projectPath:active.path,
            original, dispatchId, task:userMessage, manifest:exportedInputs, limits, imageLimit, model:effModel,
            signal:batchRun.controller.signal,assertCurrent:check,progress,en:locale==='en',
            render:async ({dir,angle,id,prompt,output})=>{
              const isolated={};
              let stalled=false;
              const interrupt=()=>{if(!batchRun.aborted) isolated.child?.kill('SIGTERM');};
              const artifacts=observeAgyImages({...imageRecovery,dir,id,key:angle,output,isolated:true,
                signal:batchRun.controller.signal,assertCurrent:check,progress,interrupt});
              const retry=retryWatch(`${id}/${angle}`);
              const stop=watchImageOutput({...retry,dir,timeoutMs:imageIdleMs,onTimeout:()=>{stalled=true;interrupt();}});
              try {
                const turn=await runSingleAgyTurn({stageId:activeStage,projectDir:dir,prompt,isolated,artifacts,locale,dispatchId,retryLogPath:retry.retryLogPath,
                  model:effModel,effort:effEffort,autoApprove:sysCfg.agyAutoApprove!==false,timeoutSec:Number(sysCfg.agyTimeoutSec)||0,
                  extraEnv:{MORPHOGEM_IMAGE_DISPATCH:dispatchId,MORPHOGEM_IMAGE_ANGLE:angle,MORPHOGEM_NODE_ID:id}}).catch(error=>({error}));
                stop();check();
                if (await artifacts.finish()) return {conversationId:artifacts.conversationId,response:'Recovered agy candidate'};
                if (stalled) throw Object.assign(imageRouteError('IMAGE_STALLED',locale==='en'), {target:`${id}/${angle}`});
                return turn;
              } finally {
                stop();artifacts.stop();
                await fs.rm(retry.retryLogPath,{force:true}).catch(()=>{});
                if (artifacts.conversationId) (dispatchRec.imageSessions??=[]).push({id,angle,conversationId:artifacts.conversationId});
              }
            }});
          timings.wavesMs=Math.round(performance.now()-started);
          dispatchRec.batch={...out,limit:imageLimit};
          sess.lastResponse = `${locale==='en'?'Registered images':'已对齐并登记图片'}: ${out.count} · ${locale==='en'?'resumed':'复用'} ${out.reused} · ${locale==='en'?'peak':'并发峰值'} ${out.peak}`;
          progress(sess.lastResponse);
        } catch(err) {
          check();
          if (err.code!=='IMAGE_CAPACITY') throw err;
          reduceCapacity();
          if (!hybrid || !err.explicit503 || err.hadOutput || !(await fs.readFile(active.path)).equals(original)) throw err;
          direct = true;
          dispatchRec.fallbackReason='AGY_IMAGE_HTTP_503';
          progress('agy HTTP 503 → BananaWebMCP / Flow');
          await runDirect();
        }
      } else if (direct) {
        await runDirect();
      } else if (!branchBatch) {
        const latestProj = scoreResults ? (await unpackProject(await fs.readFile(active.path))).project : project;
        const latestG = ensureNodeGraph(latestProj);
        const existingWorkFiles = await discoverExistingWorkFiles(projectDir, latestG, lockInfo.targetNodeIds, activeStage, exportedInputs);
        assertRunCurrent(workerRun);
        const prompt = buildStageSessionPrompt({
          stage: activeStage,
          subStage: isSplitAuditScoring ? 'split_audit' : isViewsAuditScoring ? 'views_audit' : selection.subStage,
          appRoot, project:latestProj, projectPath:active.path, projectDir, targetNodeIds:lockInfo.targetNodeIds,
          locale, userMessage, scoreResults, splitAuditInputs, viewsAuditInputs, exportedInputs, existingWorkFiles,
          freshSession:effectiveForceNew,
        });
        const imageTask = imageJob ? await nativeImageTask(g,chosenTargetIds,projectDir,dispatchId,prompt,locale === 'en') : null;
        sess.lastPrompt = trimText(imageTask?.prompt || prompt);
        const {model: effModel, effort: effEffort} = resolveEffectiveAgyModelConfig(sysCfg, activeStage, {model, effort});
        sess.lastModel = dispatchRec.model = effModel;
        sess.lastEffort = dispatchRec.effort = effEffort;
        const run = workerRun;
        let stalled = false, takingOver = false;
        const single = imageTask?.expected.length === 1 ? imageTask.expected[0] : null;
        const artifacts = single?.required && /^[a-z0-9_-]+$/i.test(single.id) ? observeAgyImages({
          ...imageRecovery, dir:imageTask.work,id:single.id,key:single.key,isolated:!sess.conversationId,
          output:path.join(imageTask.work,`${single.id}_raw_${single.key}.png`),
          signal:run.controller.signal,assertCurrent:check,progress,interrupt:()=>{takingOver=true;run.child?.kill('SIGTERM');},
        }) : null;
        const retry = imageTask?.expected.length ? retryWatch(single?.id || activeStage) : null;
        const stopWatching = retry ? watchImageOutput({
          ...retry,dir:imageTask.work, timeoutMs:imageIdleMs,
          onProgress:name => {
            const text = `${locale === 'en' ? 'Image saved' : '生图文件已落盘'}: ${name}`;
            appendSessionLog(activeStage,{kind:'system',text});
            sessionMgr?.updateInternalProgress?.(text);
          },
          onTimeout:() => {
            if (run !== workerRun || run.aborted) return;
            stalled = true;
            run.child?.kill('SIGTERM');
          },
        }) : null;
        const turn = await useSlot(activeStage === 'scoring' ? 'audit' : 'blender', () => runSingleAgyTurn({
          stageId:activeStage, projectDir, prompt:imageTask?.prompt || prompt, convId:sess.conversationId, locale, model:effModel, effort:effEffort, artifacts,
          retryLogPath:retry?.retryLogPath,
          autoApprove:sysCfg.agyAutoApprove !== false,
          extraEnv:imageTask ? {MORPHOGEM_IMAGE_DISPATCH:dispatchId} : null,
          timeoutSec:Number.isFinite(Number(sysCfg.agyTimeoutSec)) ? Number(sysCfg.agyTimeoutSec) : 0, dispatchId,
        })).catch(error => {
          if (!imageTask || error.code === 'AGY_ABORTED') throw error;
          return {error};
        }).finally(async () => {
          stopWatching?.();artifacts?.stop();
          if (retry) await fs.rm(retry.retryLogPath,{force:true}).catch(()=>{});
        });
        assertRunCurrent(run);
        if (imageTask) {
          const recovered = await artifacts?.finish();
          if (stalled || takingOver || recovered) turn.error = imageRouteError('IMAGE_STALLED',locale === 'en');
          const route = await verifyImageTurn({task:imageTask, ...turn, original, file:active.path, fallback:hybrid,
            manifest:exportedInputs, assertCurrent:()=>assertRunCurrent(run), en:locale === 'en'}).catch(err=>{
              if (err.code==='IMAGE_CAPACITY') reduceCapacity();
              throw err;
            });
          if (route === 'banana') reduceCapacity();
          if (route === 'recovered') {
            sess.lastResponse = locale === 'en' ? 'Verified the new output on disk. No retry; dispatch independent scoring.' : '已核验本轮新图写回成功，不再重复生图，请派发独立打分。';
            appendSessionLog(activeStage,{kind:'system',text:sess.lastResponse});
          } else if (route === 'banana') {
            assertRunCurrent(workerRun);
            direct = true;
            dispatchRec.fallbackReason = 'AGY_IMAGE_HTTP_503';
            appendSessionLog(activeStage,{kind:'system',text:'agy HTTP 503 → BananaWebMCP / Flow'});
            await runDirect();
          }
        }
      }

      if (scheduled && masterRun?.goalMode && (imageJob || (allModels && ['clay','uv_coloring'].includes(activeStage) && selection.subStage !== 'clay_assembly'))) {
        const after = await fs.readFile(active.path);
        if (!after.equals(original)) {
          const updated = (await unpackProject(after)).project.nodeGraph;
          workerRun.reviewIds = targets.flatMap(n=>{
            const next=getNode(updated,n.id);
            if (!next) return [];
            if (next.type==='blender_model') {
              const sc=resolveDownstreamScorerNode(updated,n.id);
              return sc && next.data.selectedId !== n.data.selectedId ? [sc.id] : [];
            }
            if (next.type==='part_design') return next.params.enableSplitAudit && next.data.image?.sha256 !== n.data.image?.sha256 ? [n.id] : [];
            return next.params.enableViewsAudit && getViewKeysForNode(next).some(k=>next.data.views[k]?.sha256 !== n.data.views[k]?.sha256) ? [n.id] : [];
          });
        }
      }
      sess.turnCount += 1;
      sess.status = 'completed';
      await sessionMgr?.syncActiveFromDiskIfChanged?.({broadcast: true});

      const graphSummary = await readGraphSummaryForPath(active.path);
      if (scoreResults) refreshScoreResults(scoreResults, graphSummary);
      assertRunCurrent(workerRun);
      dispatchRec.status = 'completed';
      dispatchRec.finishedAt = new Date().toISOString();
      dispatchRec.durationMs = Math.max(0, Date.now() - startedMs);
      dispatchRec.conversationId = sess.conversationId || '';
      dispatchRec.summary = trimText(sess.lastResponse || '', 2400);
      dispatchRec.scoreResults = scoreResults;
      dispatchRec.logs = Array.isArray(sess.logs) ? sess.logs.slice(-60).map(l => ({...l})) : [];
      syncMasterDispatchCard(dispatchRec);

      await persistSessions();
      await sessionMgr?.finishInternalStageRun?.({ok: true});
      broadcastEvent('dispatch-complete', {stage: activeStage, dispatchId, dispatch: dispatchRec});
      broadcastEvent('run-complete', {stage: activeStage, dispatchId, session: sess, scoreResults, graphSummary});
      return {
        ok: true,
        dispatchId,
        stage: activeStage,
        freshSession: effectiveForceNew,
        durationMs: dispatchRec.durationMs,
        model: dispatchRec.model || '',
        effort: dispatchRec.effort || '',
        session: sess,
        summary: sess.lastResponse || '',
        scoreResults,
        graphSummary,
      };
    } catch (err) {
      if (err?.code === 'IMAGE_STALLED' && err.target) err.message = `${err.target}: ${err.message}`;
      if (codex && workerRun.aborted) err = Object.assign(Error('Codex CLI stopped / 已停止生图'), {code:'AGY_ABORTED'});
      else if (codex) err = Error(`Codex CLI: ${err.message}`);
      else if (direct && workerRun.aborted) err = Object.assign(Error('Banana stopped / 已停止，已提交的 Flow 任务请在网页核查'), {code:'AGY_ABORTED'});
      else if (direct) err = Error(`BananaWebMCP: ${err.message.replace(/^BananaWebMCP: /,'')}. Check Flow before retrying / 未回落 agy，请先核查 Flow 再手动重试`);
      const isAbort = err?.code === 'AGY_ABORTED';
      if (imageJob && !isAbort) {
        if (masterRun) masterRun.imageError = err.message;
        sess.lastResponse = '';
      }
      sess.status = isAbort ? 'aborted' : 'error';
      sess.lastError = String(err?.message || err);
      appendSessionLog(activeStage, {kind: 'error', text: sess.lastError});

      dispatchRec.status = isAbort ? 'aborted' : 'error';
      dispatchRec.finishedAt = new Date().toISOString();
      dispatchRec.durationMs = Math.max(0, Date.now() - startedMs);
      dispatchRec.conversationId = sess.conversationId || '';
      dispatchRec.error = sess.lastError;
      dispatchRec.logs = Array.isArray(sess.logs) ? sess.logs.slice(-60).map(l => ({...l})) : [];
      syncMasterDispatchCard(dispatchRec);

      await persistSessions().catch(() => {});
      if (workerRun.key === projectKey(sessionMgr?.getState?.()?.active)) {
        await sessionMgr?.finishInternalStageRun?.({ok: false, error: sess.lastError});
      }
      broadcastEvent('dispatch-error', {
        stage: activeStage,
        dispatchId,
        dispatch: dispatchRec,
        error: sess.lastError,
      });
      broadcastEvent('run-error', {
        stage: activeStage,
        dispatchId,
        code: err?.code || 'AGY_RUN_ERROR',
        error: sess.lastError,
        session: sess,
      });
      throw err;
    }
  }

  function refreshScoreResults(results, summary, {beforeAudit = false} = {}) {
    for (const result of results) {
      const sc = summary?.nodes?.find(n => n.type === 'model_scorer' && n.id === result.scorerNodeId);
      if (!sc) throw Error(`Cannot verify scorer ${result.scorerNodeId} on disk.`);
      result.stage = sc.activeStage;
      result.score = sc.currentScore;
      result.target_score = sc.effectiveThreshold;
      if (!(beforeAudit && sc.auditRequired && sc.auditVerdict == null)) result.passed = sc.passed === true;
    }
  }

  async function executeLoop({targetNodeId = '', locale = 'zh-CN', maxIterations = null, userMessage = '', dispatchedBy = 'direct'}, active) {
    if (!active?.path || !fsSync.existsSync(active.path)) {
      throw Error('No active saved project on disk.');
    }

    const initialProj = (await unpackProject(await fs.readFile(active.path))).project;
    const g0 = ensureNodeGraph(initialProj);
    const rawTarget = targetNodeId ? getNode(g0, targetNodeId) : g0.nodes.find(n => n.type === 'model_scorer' || n.type === 'blender_model');
    const modelNode0 = rawTarget?.type === 'model_scorer' ? resolveUpstreamMeshNode(g0, rawTarget.id) : rawTarget;
    if (!modelNode0 || modelNode0.type !== 'blender_model') {
      throw Error('Target blender_model / model_scorer node not found for closed loop.');
    }
    const scorerNode0 = rawTarget?.type === 'model_scorer' ? rawTarget : resolveDownstreamScorerNode(g0, modelNode0.id);
    const maxIter = Math.max(1, Math.min(12, Number(maxIterations || scorerNode0?.params?.maxIterations || 5)));

    const runLoopStage = params => executeStage({...params, userMessage: params.userMessage || '', forceNewSession: true, freshSession: true, locale, dispatchedBy}, active);
    let lastPassed = false;
    let lastScore = null;
    let lastStage = modelNode0.params?.stage || 'clay';
    let ran = 0;
    const history = [];

    for (let iter = 1; iter <= maxIter; iter++) {
        assertRunCurrent(workerRun);
        const curProj = (await unpackProject(await fs.readFile(active.path))).project;
        const curG = ensureNodeGraph(curProj);
        const curModel = getNode(curG, modelNode0.id);
        const curStage = curModel?.params?.stage || 'clay';
        lastStage = curStage;

        if (curStage === 'clay_assembly') {
          ran++;
          broadcastEvent('loop-step', {iteration: iter, maxIterations: maxIter, step: 'clay_assembly', stage: 'clay'});
          const asmOut = await runLoopStage({stage: 'clay', targetNodeIds: [curModel.id], userMessage});
          history.push({
            iteration: iter,
            workStage: 'clay',
            workDispatchId: asmOut?.dispatchId || null,
            workConvId: asmOut?.session?.conversationId || null,
            scoreDispatchId: null,
            scoreConvId: null,
            score: null,
            targetScore: null,
            passed: null,
          });
          break;
        }

        const workStage = (curStage === 'coloring' || curStage === 'material') ? 'uv_coloring' : 'clay';
        ran++;
        broadcastEvent('loop-step', {iteration: iter, maxIterations: maxIter, step: 'model', stage: workStage});
        const workOut = await runLoopStage({stage: workStage, targetNodeIds: [curModel.id], userMessage});
        if (workerRun.aborted) break;

        if (scorerNode0) {
          broadcastEvent('loop-step', {iteration: iter, maxIterations: maxIter, step: 'scoring', stage: 'scoring'});
          const scoreOut = await runLoopStage({stage: 'scoring', targetNodeIds: [scorerNode0.id]});
          const latestSc = scoreOut.graphSummary?.nodes?.find(n => n.id === scorerNode0.id && n.type === 'model_scorer');
          if (!latestSc) throw Error('Cannot verify closed-loop scorer on disk.');
          lastPassed = latestSc.passed === true;
          lastScore = latestSc.currentScore;
          const targetScore = latestSc.effectiveThreshold;
          history.push({
            iteration: iter,
            workStage,
            workDispatchId: workOut?.dispatchId || null,
            workConvId: workOut?.session?.conversationId || null,
            scoreDispatchId: scoreOut?.dispatchId || null,
            scoreConvId: scoreOut?.session?.conversationId || null,
            score: lastScore,
            targetScore,
            passed: lastPassed,
          });
          if (lastPassed) break;
        } else {
          history.push({
            iteration: iter,
            workStage,
            workDispatchId: workOut?.dispatchId || null,
            workConvId: workOut?.session?.conversationId || null,
            scoreDispatchId: null,
            scoreConvId: null,
            score: null,
            targetScore: null,
            passed: null,
          });
          break;
        }
    }
    const graphSummary = await readGraphSummaryForPath(active.path);
    return {ok: true, iterations: ran, passed: lastPassed, stage: lastStage, score: lastScore, history, graphSummary};
  }

  async function stopActiveRun() {
    if (!workerRun && !masterRun) return {ok: true, stopped: false};
    const stoppedWorker = workerRun?.stage || null;
    const stoppedMaster = Boolean(masterRun);
    if (workerRun) {
      workerRun.aborted = true;
      workerRun.directImageController?.abort();
      stopChildren(workerRun);
      const wc = workerRun.child;
      if (wc && !wc.killed) {
        try { wc.kill('SIGTERM'); } catch {}
        setTimeout(() => { try { if (!wc.killed) wc.kill('SIGKILL'); } catch {} }, 600).unref?.();
      }
    }
    if (masterRun) {
      masterRun.aborted = true;
      const mc = masterRun.child;
      if (mc && !mc.killed) {
        try { mc.kill('SIGTERM'); } catch {}
        setTimeout(() => { try { if (!mc.killed) mc.kill('SIGKILL'); } catch {} }, 600).unref?.();
      }
    }
    for (const d of dispatches) {
      if (d.status === 'running') {
        d.status = 'aborted';
        d.finishedAt = new Date().toISOString();
        d.error = 'Stopped by user';
        syncMasterDispatchCard(d);
      }
    }
    if (loadedProjectKey === projectKey(sessionMgr?.getState?.()?.active)) {
      await persistSessions().catch(() => {});
    }
    return {ok: true, stopped: true, stage: stoppedWorker, stoppedMaster};
  }

  async function handleAgyRequest(req, res, pathname) {
    if (pathname !== '/api/agy' && !pathname.startsWith('/api/agy/')) return false;
    const sendJson = (code, payload) => {
      res.writeHead(code, {'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store'});
      res.end(JSON.stringify(payload));
    };
    if (!sameOrigin(req)) {
      sendJson(403, {error: 'Local access only'});
      return true;
    }

    try {
      if (pathname === '/api/agy/status' && req.method === 'GET') {
        sendJson(200, await probeAgyCliStatus());
        return true;
      }

      if (pathname === '/api/agy/graph-summary' && req.method === 'GET') {
        const active = sessionMgr?.getState?.()?.active;
        if (!active?.path || !fsSync.existsSync(active.path)) {
          sendJson(200, {ok: true, hasActiveProject: false, summary: null});
          return true;
        }
        const summary = await readGraphSummaryForPath(active.path);
        const current = workerRun?.dispatchId && dispatches.find(d => d.id === workerRun.dispatchId);
        sendJson(200, {ok: true, hasActiveProject: true, projectPath: active.path, summary,
          workerRunning: Boolean(workerRun), loopRunning: Boolean(workerRun?.loopMode),
          activeDispatchId: workerRun?.dispatchId || null, activeStage: workerRun?.stage || null,
          activeTargets: current?.targetNodeIds || [], startedAt: current?.startedAt || null,
        });
        return true;
      }

      if (pathname === '/api/agy/login' && req.method === 'POST') {
        const status = await probeAgyCliStatus();
        const agyBin = status.agyPath;
        if (!agyBin) {
          sendJson(400, {error: '未找到 agy CLI 可执行文件，请先安装或配置路径。', code: 'AGY_NOT_FOUND', status});
          return true;
        }
        if (status.authenticated) {
          sendJson(200, {ok: true, alreadyAuthenticated: true, status});
          return true;
        }
        const spec = buildSpawnSpec(agyBin, ['login'], {detached: true, stdio: 'ignore'});
        const child = spawn(spec.command, spec.args, spec.options);
        child.unref();
        sendJson(200, {
          ok: true,
          launched: true,
          status,
          message: '已触发 agy login 登录流程，请在弹出的浏览器窗口完成授权后点击「刷新状态」。',
        });
        return true;
      }

      if (pathname === '/api/agy/sessions' && req.method === 'GET') {
        await ensureProjectSessionsLoaded();
        sendJson(200, snapshotSessionsPayload());
        return true;
      }

      if (pathname === '/api/agy/events' && req.method === 'GET') {
        await ensureProjectSessionsLoaded();
        res.writeHead(200, {
          'Content-Type': 'text/event-stream; charset=utf-8',
          'Cache-Control': 'no-cache, no-transform',
          'Connection': 'keep-alive',
        });
        res.write(`data: ${JSON.stringify({event: 'init', ...snapshotSessionsPayload()})}\n\n`);
        sseClients.add(res);
        const pingTimer = setInterval(() => {
          try {
            res.write(': ping\n\n');
          } catch {
            clearInterval(pingTimer);
            sseClients.delete(res);
          }
        }, 25000);
        pingTimer.unref?.();
        req.on('close', () => {
          clearInterval(pingTimer);
          sseClients.delete(res);
        });
        return true;
      }

      if (pathname === '/api/agy/master/run' && req.method === 'POST') {
        const contentType = String(req.headers['content-type'] || '').toLowerCase();
        let params;
        if (contentType.includes('application/octet-stream')) {
          const rawBuf = await readBodyBuffer(req);
          if (isRunning()) throw conflict('Cannot upload a project during an agy run.');
          await sessionMgr?.saveArchiveBytes?.(rawBuf);
          const tgtHdr = String(req.headers['x-target-nodes'] || '').trim();
          const msgHdr = String(req.headers['x-user-message'] || '').trim();
          params = {
            intentStage: String(req.headers['x-intent-stage'] || '').trim() || null,
            targetNodeIds: tgtHdr ? tgtHdr.split(',').map(s => s.trim()).filter(Boolean) : null,
            userMessage: msgHdr ? decodeURIComponent(msgHdr) : '',
            forceNewSession: String(req.headers['x-force-new'] || '') === '1',
            locale: String(req.headers['x-locale'] || 'zh-CN'),
            model: String(req.headers['x-agy-model'] || '').trim(),
            effort: String(req.headers['x-agy-effort'] || '').trim(),
            goalMode: String(req.headers['x-goal-mode'] || '') === '1',
            maxGoalRounds: Number(req.headers['x-goal-max-rounds'] || 8) || 8,
            freshWorkers: String(req.headers['x-fresh-workers'] || '1') !== '0',
          };
        } else {
          const raw = await readBodyBuffer(req, 2 * 1024 * 1024);
          params = JSON.parse(raw.toString('utf8') || '{}');
        }
        const out = await runMasterSession(params);
        sendJson(200, out);
        return true;
      }

      if (pathname === '/api/agy/dispatch' && req.method === 'POST') {
        const raw = await readBodyBuffer(req, 2 * 1024 * 1024);
        const body = JSON.parse(raw.toString('utf8') || '{}');
        const reuseSession = body.reuseSession === true;
        const forceNewSession = reuseSession
          ? false
          : (typeof body.forceNewSession === 'boolean' ? body.forceNewSession : true);
        const out = await runStageSession({
          ...body,
          reuseSession,
          forceNewSession,
          dispatchedBy: body.dispatchedBy || 'master',
        });
        sendJson(200, out);
        return true;
      }

      if (pathname === '/api/agy/run-stage' && req.method === 'POST') {
        const contentType = String(req.headers['content-type'] || '').toLowerCase();
        let params;
        if (contentType.includes('application/octet-stream')) {
          const rawBuf = await readBodyBuffer(req);
          if (isRunning()) throw conflict('Cannot upload a project during an agy run.');
          await sessionMgr?.saveArchiveBytes?.(rawBuf);
          const tgtHdr = String(req.headers['x-target-nodes'] || '').trim();
          const msgHdr = String(req.headers['x-user-message'] || '').trim();
          params = {
            stage: String(req.headers['x-agy-stage'] || '').trim() || null,
            targetNodeIds: tgtHdr ? tgtHdr.split(',').map(s => s.trim()).filter(Boolean) : null,
            userMessage: msgHdr ? decodeURIComponent(msgHdr) : '',
            forceNewSession: String(req.headers['x-force-new'] || '') === '1',
            locale: String(req.headers['x-locale'] || 'zh-CN'),
            model: String(req.headers['x-agy-model'] || '').trim(),
            effort: String(req.headers['x-agy-effort'] || '').trim(),
          };
        } else {
          const raw = await readBodyBuffer(req, 2 * 1024 * 1024);
          params = JSON.parse(raw.toString('utf8') || '{}');
        }
        const out = await runStageSession(params);
        sendJson(200, out);
        return true;
      }

      if (pathname === '/api/agy/run-closed-loop' && req.method === 'POST') {
        const raw = await readBodyBuffer(req, 1024 * 1024);
        const body = JSON.parse(raw.toString('utf8') || '{}');
        const out = await runClosedLoop(body);
        sendJson(200, out);
        return true;
      }

      if (pathname === '/api/agy/stop' && req.method === 'POST') {
        sendJson(200, await stopActiveRun());
        return true;
      }

      if (pathname === '/api/agy/reset-session' && req.method === 'POST') {
        const raw = await readBodyBuffer(req, 65536);
        await ensureProjectSessionsLoaded();
        if (isRunning()) throw conflict('Cannot reset sessions while an agy run is active.');
        const body = JSON.parse(raw.toString('utf8') || '{}');
        const stageId = String(body.stage || '').trim();
        if (stageId === 'all') {
          if (masterRun || workerRun) {
            sendJson(409, {error: 'Cannot reset sessions while an agy run is active.'});
            return true;
          }
          masterSession = defaultEmptyStageSession('master');
          sessions = createEmptySessionsMap();
          dispatches = [];
          await persistSessions();
          broadcastEvent('session-reset', {stage: 'all', master: masterSession, sessions, dispatches});
          sendJson(200, snapshotSessionsPayload());
          return true;
        }
        if (stageId === 'master') {
          if (masterRun) {
            sendJson(409, {error: 'Master session is currently running; stop it first.'});
            return true;
          }
          masterSession = defaultEmptyStageSession('master');
          dispatches = [];
          await persistSessions();
          broadcastEvent('session-reset', {stage: 'master', session: masterSession, dispatches});
          sendJson(200, snapshotSessionsPayload());
          return true;
        }
        if (!AGY_STAGE_IDS.includes(stageId)) {
          sendJson(400, {error: `Unknown agy session stage: ${stageId}`});
          return true;
        }
        if (workerRun && workerRun.stage === stageId) {
          sendJson(409, {error: `Worker ${stageId} is currently running; stop it first.`});
          return true;
        }
        sessions[stageId] = defaultEmptyStageSession(stageId);
        await persistSessions();
        broadcastEvent('session-reset', {stage: stageId, session: sessions[stageId]});
        sendJson(200, snapshotSessionsPayload());
        return true;
      }

      sendJson(404, {error: 'Unknown agy endpoint'});
      return true;
    } catch (err) {
      const code = err?.statusCode || 400;
      sendJson(code, {
        ok: false,
        code: err?.code || 'AGY_ERROR',
        error: err?.message || String(err),
      });
      return true;
    }
  }

  function close() {
    for (const runObj of [workerRun, masterRun]) {
      if (runObj) runObj.aborted = true;
      runObj?.directImageController?.abort();
      stopChildren(runObj);
      if (runObj?.child && !runObj.child.killed) {
        try { runObj.child.kill('SIGTERM'); } catch {}
      }
    }
    for (const client of [...sseClients]) {
      try { client.end(); } catch {}
    }
    sseClients.clear();
  }

  return {
    handleAgyRequest,
    isRunning,
    runMasterSession,
    runStageSession,
    runClosedLoop,
    stopActiveRun,
    getSessionsSnapshot: async () => {
      await ensureProjectSessionsLoaded();
      return snapshotSessionsPayload();
    },
    close,
  };
}
