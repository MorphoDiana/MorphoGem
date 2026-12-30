// MorphoGem In-App Antigravity CLI (agy) 5-Session Orchestrator & Headless Stream-JSON Runner
import fs from 'node:fs/promises';
import fsSync from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import {spawn, execFile} from 'node:child_process';
import {promisify} from 'node:util';
import {fileURLToPath} from 'node:url';
import {sameOrigin, atomicWrite, readSystemSettings, productionHealth, productionTempRoot} from './server-blender.mjs';
import {unpackProject} from '../public/mgem-project.mjs';
import {defaultDeliveryMode,projectSettings} from '../public/agent-model-settings.mjs';
import {bindingContext,withProjectTransaction} from './server-project-tx.mjs';
import {createProjectSkills} from './server-project-skills.mjs';
import {loadAllMods} from './server-mods.mjs';
import {createMasterLedger,remainingQuota} from './server-master-ledger.mjs';
import {createMasterController,reserveApiEffect,recoverProjectPublication} from './server-master-controller.mjs';
import {apiProduction,estimateWorkerJob,renderAuditViews} from '../scripts/agent-studio-workers.mjs';
import {productionImageChannel} from '../scripts/agent-image.mjs';
import {createRouteRuntime,runApiAudit,createPreviewStore,imageInfo} from './server-agent-runtime.mjs';
import {imageBudgetMicros,productionBudget,productionSettings,wholeViewOrder} from '../public/production-budget.mjs';
import {guard,digest,publicError,parseFrame,matchesDefinition,MASTER_ERROR_CODES} from '../scripts/master-schema.mjs';
import {detectResumableParallelBatch} from '../scripts/agent-parallel.mjs';
import {tripoStages} from '../scripts/agent-route.mjs';
import {TripoPausedError,ensureTripoReady} from '../scripts/agent-tripo.mjs';
import {createMasterBackend,createBlenderRun,agentWorkspace,exportAgentCheckpoints} from './server-blender-agent.mjs';
import {parseSchedulerAction,normalizeExportOptions,sendExportDownload} from '../scripts/agent-export.mjs';
import {workerInvocation} from '../scripts/agent-worker-cli.mjs';

import {deriveLowPoly} from '../scripts/agent-model-plan.mjs';
import {readAgentTrace,readAgentTraceImage,readAgentTraceModel} from './server-agent-trace.mjs';
import {resolveTracks,activeAgent, agentCommand, agentEnvironment, agentInvocation, agyProfilePath} from './server-agent-config.mjs';
import {
  AGY_MASTER_SESSION_META,
  AGY_STAGE_IDS,
  AGY_SESSION_STAGES,
  scorerPassed,
  getViewKeysForNode,
  ensureNodeGraph,
  getNode,
  resolveUpstreamMeshNode,
  resolveDownstreamScorerNode,
  selectAgyStageExecution,
} from '../public/node-graph.mjs';
import {
  GOAL_COMPLETE_MARKER,
  GOAL_WAITING_USER_MARKER,
  computeLockedNodesForStage,
  buildStageSessionPrompt,
  buildGraphStatusSummary,
  buildMasterSessionPrompt,
} from '../public/node-graph-prompts.mjs';
import {
  exportInputsForProject,
  prepareSplitAuditForNode,
  prepareViewsAuditForNode,
  runScoreBlenderNode,
} from '../scripts/node-graph-cli.mjs';

const execFileAsync = promisify(execFile);
const defaultAppRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

const MAX_LOGS_PER_SESSION = 200;
const MAX_TEXT_FIELD_LEN = 32768;

function trimText(val, maxLen = MAX_TEXT_FIELD_LEN) {
  const s = String(val || '');
  return s.length > maxLen ? s.slice(-maxLen) : s;
}

// Terminate only live children owned by this run. On Windows the tracked PID
// may be a command wrapper; killing just that wrapper leaves its workers running.
const stoppingChildren = new WeakMap();
function stopRunProcesses(run) {
  if (!run) return Promise.resolve();
  run.aborted = true;
  return Promise.all([run.child, ...(run.partChildren || [])].map(child => {
    if (!child?.pid || child.exitCode !== null || child.signalCode !== null) return;
    if (stoppingChildren.has(child)) return stoppingChildren.get(child);
    const stop = new Promise(resolve => {
      if (process.platform === 'win32') {
        execFile('taskkill.exe', ['/PID', String(child.pid), '/T', '/F'], {windowsHide:true, timeout:1500}, err => {
          if (err && child.exitCode === null && child.signalCode === null) child.kill();
          resolve();
        });
      } else {
        child.once('exit', resolve);
        const signal = sig => {
          if (child.exitCode !== null || child.signalCode !== null) return;
          try {
            if (run.partChildren?.has(child)) process.kill(-child.pid, sig);
            else child.kill(sig);
          } catch { child.kill(sig); }
        };
        signal('SIGTERM');
        setTimeout(() => signal('SIGKILL'), 600).unref();
      }
    });
    stoppingChildren.set(child, stop);
    return stop;
  }));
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

function buildSpawnSpec(agyBin, args, spawnOpts = {}, id = 'antigravity') {
  const lower = agyBin.toLowerCase();
  if (/\.(mjs|js|cjs)$/.test(lower)) {
    const env = spawnOpts.env || {...process.env};
    return {
      ...agentCommand({id,bin:agyBin},args,env),
      options: {...spawnOpts, env, shell: false, windowsHide: true},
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

function parseAgyModelsOutput(raw) {
  const out = [];
  const seen = new Set();
  for (const line of String(raw || '').split(/\r?\n/)) {
    const trimmed = line.trim().replace(/^[*•-]\s+/, '');
    if (!trimmed || /^[-=]+$/.test(trimmed)) continue;
    const m = trimmed.match(/^([a-zA-Z0-9._:/-]+)\s*(.*)$/);
    if (!m) continue;
    const slug = m[1];
    if (/^(model|models|id|slug|name|available)$/i.test(slug)) continue;
    if (seen.has(slug)) continue;
    seen.add(slug);
    const label = m[2] ? m[2].trim() : slug;
    out.push({slug, label});
  }
  return out;
}

export function normalizeStageStringMap(raw, maxLen = 120) {
  const out = {};
  for (const id of AGY_STAGE_IDS) {
    const val = raw && typeof raw === 'object' ? String(raw[id] || '').trim().slice(0, maxLen) : '';
    out[id] = val;
  }
  return out;
}

// agy model variants already select an effort; don't override it with inherited settings.
function modelEffort(model) {
  return /-(none|low|medium|high|xhigh|max)$/i.exec(model)?.[1].toLowerCase();
}

function resolveTurnModel(agent, legacy) {
  if (agent && agent.id !== 'antigravity') return {model: agent.model, effort: ''};
  const model = agent ? agent.model : legacy.model;
  return {model, effort: modelEffort(model) || legacy.effort};
}

export function resolveEffectiveAgyModelConfig(sysCfg = {}, roleOrStage = 'master', {model = '', effort = ''} = {}) {
  const explicitModel = String(model || '').trim();
  const explicitEffort = String(effort || '').trim();
  const cfg = sysCfg && typeof sysCfg === 'object' ? sysCfg : {};
  const globalModel = String(cfg.agyModel || '').trim();
  const globalEffort = String(cfg.agyEffort || '').trim();

  if (roleOrStage === 'master') {
    return {
      model: explicitModel || String(cfg.agyMasterModel || '').trim() || globalModel,
      effort: explicitEffort || String(cfg.agyMasterEffort || '').trim() || globalEffort,
    };
  }
  const st = AGY_STAGE_IDS.includes(roleOrStage) ? roleOrStage : '';
  const stageModel = st ? String(cfg.agyStageModels?.[st] || '').trim() : '';
  const stageEffort = st ? String(cfg.agyStageEfforts?.[st] || '').trim() : '';
  return {
    model: explicitModel || stageModel || String(cfg.agyWorkerModel || '').trim() || globalModel,
    effort: explicitEffort || stageEffort || String(cfg.agyWorkerEffort || '').trim() || globalEffort,
  };
}

export async function probeAgyCliStatus() {
  const settings = await readSystemSettings();
  const profilePath = await agyProfilePath();
  const agyPath = profilePath ?? await findAgyCliExecutable(settings);
  const installCommand = process.platform === 'win32'
    ? 'irm https://antigravity.google/cli/install.ps1 | iex'
    : 'curl -fsSL https://antigravity.google/cli/install.sh | bash';

  const stageModels = normalizeStageStringMap(settings.agyStageModels, 120);
  const stageEfforts = normalizeStageStringMap(settings.agyStageEfforts, 32);
  const effectiveModels = {
    master: resolveEffectiveAgyModelConfig(settings, 'master').model,
    ...Object.fromEntries(AGY_STAGE_IDS.map(id => [id, resolveEffectiveAgyModelConfig(settings, id).model])),
  };

  const base = {
    ok: true,
    architecture: 'master-dispatch',
    installed: Boolean(agyPath),
    agyPath: agyPath || '',
    configuredPath: profilePath ?? (settings.agyCliPath || ''),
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

const defaultBudget={maxDecisionTurns:12,maxModelRequests:96,maxToolCalls:256,maxJobs:128,maxParallel:4,
  maxAttemptsPerStage:5,maxTokens:4194304,maxImages:256,maxTripoCalls:64,maxCostMicros:10000000,maxActiveMs:3600000};
const routeProfile=tracks=>digest([tracks.master,tracks.worker]);

// Old UI tasks recorded false for a blank cap as well as for an explicit
// refusal. Only recognize the original, unqualified UI creation event.
function defaultApiMessage(saved) {
  if (saved?.track!=='api' || saved.forkScope || saved.policy?.feeAuthorized!==false) return false;
  const events=saved.trustedEvents;
  const ids=Object.keys(saved.messages??{});
  if (!ids.length || !ids.every(id=>Number.isSafeInteger(events?.[id]?.answer?.seq))) return false;
  const first=ids.reduce((a,b)=>events[a].answer.seq<events[b].answer.seq?a:b);
  const {text:message,locale}=saved.messages[first];
  const body={type:'UserMessageReceived',message,eventId:first};
  return [digest(body),digest({...body,locale})].includes(events[first].hash);
}
const uiActions=['status','inspect','pause','export','skill'];
const isUuid=x=>matchesDefinition('uuid',x);
function only(obj,names) {
  guard(obj && typeof obj==='object' && !Array.isArray(obj) && Object.keys(obj).every(k=>names.includes(k)));
}
function safeUi(value) {
  if (Array.isArray(value)) return value.map(safeUi);
  if (value && typeof value==='object') return Object.fromEntries(Object.entries(value)
    .filter(([k])=>!/(?:proof|stack|apiKey|password|authorization|secret|token$|filePath|folder|rawResponse)/i.test(k))
    .map(([k,v])=>[k,safeUi(v)]));
  return typeof value==='string' && /[a-z]:[\\/]|\\\\|(?:^|\s)\/(?:home|tmp|users|var|mnt|root|private|etc|opt)\/|sk-[\w-]{8,}|Bearer\s|(?:key|secret|password)\s*[:=]|\n\s*at\s/i.test(value)?'[redacted]':value;
}
export function legacyMasterProposal(text,s,{enabled=false}={}) {
  if (!enabled) return null;
  const matches=[...text.matchAll(/<!--\s*MORPHOGEM_(DISPATCH|ACTION|WAITING_USER|GOAL_COMPLETE)\b/g)];
  if (!matches.length) return null;
  guard(matches.length===1 && !text.includes('MORPHOGEM_GOAL_COMPLETE'));
  const kind=matches[0][1];
  const marker=text.slice(matches[0].index);
  if (kind==='ACTION') {
    const json=/^<!--\s*MORPHOGEM_ACTION\s+([\s\S]*?)\s*-->\s*$/.exec(marker);
    guard(json);
    parseFrame(json[1]);
  } else guard(/^<!--\s*MORPHOGEM_(?:DISPATCH|WAITING_USER)\s*-->\s*$/.test(marker));
  if (kind==='WAITING_USER') return {action:'pause',args:{mode:'drain',reason:'Waiting for user'}};
  if (kind==='DISPATCH') {
    guard(s.planId && s.intent==='production' && !s.userGate && (!s.pendingDecision ||
      s.pendingDecision.allowed.includes('advance')),'APPROVAL_REQUIRED');
    return {action:'advance',args:{planId:s.planId,until:'one_stage',maxJobs:1,
      ...(s.pendingDecision && {decisionId:s.pendingDecision.decisionId})}};
  }
  const parsed=parseSchedulerAction(text);
  guard(parsed);
  const {type,...args}=parsed;
  if (args.mode==='ids') for (const k of ['count','dedupeByPart','stages','partIds']) delete args[k];
  return {action:'export',args};
}

// Project only the current operation. A worker ticket also contains private
// instructions, estimates and input details that do not belong in the UI.
function traceNodes(s,run) {
  const jobs=s?.operations[s.activeOperationId]?.jobs ?? [];
  const nodes=jobs.filter(j=>j.status==='running').map(j=>({
    runId:j.jobId,stage:j.stage,partId:j.partId || '',
    partName:s.bom?.parts.find(p=>p.id===j.partId)?.name || j.partId || '',
    role:j.kind==='audit_only'?'audit':j.kind==='mirror'?'mirror':j.stage.startsWith('tripo_')?'tripo':'builder',
    startedAt:j.startedAt,sourceId:j.sourceId,headId:j.kind==='audit_only'?j.sourceId:'',
  }));
  if (nodes.length) return nodes;
  const turn=s?.activity.running.map(id=>s.turns[id]).find(t=>t && !t.ended);
  if (turn) return [{partId:'',partName:'',role:'scheduler',stage:'scheduler',
    startedAt:turn.startedAt,runId:run?.traceRun || s.taskId,headId:run?.traceBase || ''}];
  return run?.activeNodes ? Array.from(run.activeNodes.values()) : [];
}

export function createMasterHost({sessionMgr,broadcast,options={},kill}) {
  const tasks=new Map(),streams=new Set(),current=new Map();
  const invalidated=task=>task.projectPath!==active()?.path || task.projectId!==active()?.id;
  const active=()=>sessionMgr.getState().active;
  const key=a=>JSON.stringify([a?.path,a?.id]);
  const check=a=>guard(a?.id && a.path && key(active())===key(a),'SCOPE_DENIED');
  const inputsOf=w=>w.images.map((row,i)=>({inputId:'input-'+i,bytes:row.data,role:row.role??'proportion_ruler_guide',
    ...(row.role==='mask_ref' && {summary:row.instruction.slice(0,2000)}),
    label:row.label??'',primary:!!row.primary,view:row.view??'image'}));
  function send(stream,payload) {
    if (stream.key!==key(active())) return stream.res.end();
    if (stream.taskId && stream.taskId!==payload.taskId) return;
    if (!stream.taskId) stream.taskId=payload.taskId;
    if (stream.buffer) return stream.buffer.push(payload);
    if (payload.seq<=stream.after) return;
    stream.after=payload.seq;
    stream.res.write('id: '+payload.seq+'\ndata: '+JSON.stringify({event:'master-event',...payload})+'\n\n');
  }
  function onEntry(a,frame) {
    if (key(a)!==key(active())) return;
    frame=safeUi(frame);
    broadcast?.('master-event',frame);
    for (const stream of streams) send(stream,frame);
  }
  async function open(a,taskId,create,resuming=false,fresh=false) {
    check(a);
    const projectDir=path.dirname(a.path),root=path.join(projectDir,'work','master');
    const projectId=a.id;
    if (await recoverProjectPublication(a.path,projectId))
      await sessionMgr.syncActiveFromDiskIfChanged?.({broadcast:true,force:true});
    check(a);
    let saved;
    if (taskId!==undefined) guard(isUuid(taskId));
    const automatic=create?.autoProduction;
    if (!automatic && !fresh) taskId??=current.get(key(a));
    const tracks=await resolveTracks();
    const confirmEachStage=automatic?.confirmEachStage??(tracks.confirmEachStage===true);
    // Keep active plans and prior authorizations pinned. An idle chat predating
    // edits to the project must not become the next build's configuration.
    // An existing blank-mode chat and project predate the delivery selector.
    // Comparing to a new build's default would lose the existing authorization.
    const chatSettings=(s,w)=>productionSettings(w.settings,false,
      w.settings.deliveryMode??(s.settings.deliveryMode===undefined?null:defaultDeliveryMode));
    const newChat=(s,w)=>create && !create.taskId && !automatic && !s.trustedEvents[create.eventId] &&
      (['COMPLETED','FAILED'].includes(s.state) ||
       s.state==='IDLE' && !s.activeBomId && !s.forkScope && !s.policy.automaticProduction && !s.userGate &&
       !s.wakeQueue.some(w=>w.status!=='consumed') &&
       (s.settingsDigest!==digest(chatSettings(s,w)) ||
        !!s.policy.confirmEachStage!==confirmEachStage));
    // A cap change must not switch runtimes, bump the epoch or enqueue a turn.
    const profileId=routeProfile(tracks);
    const prior=tasks.get(key(a)+taskId);
    function changedColoring(s,w) {
      if (s.settings.localModelingOnly || !s.bom || !s.plan || s.forkScope || s.activeOperationId || s.userGate ||
          !['READY','DECISION','PAUSED'].includes(s.state) || w.inputDigest!==s.inputDigest) return false;
      const live=productionSettings(w.settings,false,s.settings.deliveryMode??null);
      return live.hardSurfaceColoring!==s.settings.hardSurfaceColoring &&
        digest({...s.settings,hardSurfaceColoring:live.hardSurfaceColoring})===digest(live);
    }
    const managed=!options.runtimeFactory && !options.runtime;
    const api=managed && tracks.master.track==='api';
    const route=r=>r.track==='cli'?r:{track:'api',providerId:r.id,model:r.model};
    const assertRoute=async()=>{
      const live=await resolveTracks();
      guard(profileId===routeProfile(live),'SCOPE_DENIED');
    };
    const runtimeOptions={findAgy:findAgyCliExecutable,...options.runtimeOptions,reserve:reserveApiEffect,assertRoute};
    async function inspectRuntime(ctx) {
      let runtime;
      try {
        runtime=await (options.runtimeFactory?.(ctx)??options.runtime??(managed?
          createRouteRuntime({...route(tracks.master),role:'scheduler'},runtimeOptions):null));
        guard(runtime,'RUNTIME_INCOMPATIBLE');
        const caps=await runtime.capabilities();
        guard(caps,'RUNTIME_INCOMPATIBLE');
        return {runtime,caps,diagnostic:{capabilityStatus:'enabled'}};
      } catch (e) {
        if (!runtime && api) throw e;
        await runtime?.close?.();
        const reason=safeUi((e.status || runtime) ? e.message : publicError(e).code);
        const readable=typeof reason==='string' && reason && reason!=='[redacted]' &&
          !/[\\/]|[\r\n]|(?:api[-_ ]?key|authorization|password|bearer|secret|token)\b/i.test(reason);
        return {runtime:null,caps:null,diagnostic:{capabilityStatus:e.status||'disabled',
          reason:readable?reason.slice(0,300):'Unverified CLI role'}};
      }
    }
    let inspected,stale=false;
    if (prior) {
      let s=await prior.controller.ledger.state();
      if (s.state==='RECOVERING' && !s.activeOperationId &&
        Object.values(s.externalEffects).some(e=>e.status==='unknown' && e.createdOpId))
        s=await prior.controller.recover();
      const w=await prior.refresh();
      if (newChat(s,w)) return open(a,undefined,create,false,true);
      if (prior.profileId===profileId && prior.runtime && managed && !api) {
        // A blank route may resolve to a new native default. Recheck the
        // pinned binary, configuration and proof before reusing this runtime.
        try { await prior.runtime.capabilities(); }
        catch { stale=true; }
      }
      if (prior.profileId===profileId && (!prior.runtime || stale)) {
        // Re-read the host's capability record even on status requests. No
        // client is launched until an explicit probe has enabled its role.
        inspected=await inspectRuntime({projectId,taskId,projectDir,projectPath:a.path});
        if (!inspected.runtime && !prior.runtime) Object.assign(prior.summary,inspected.diagnostic);
      }
      if (!stale && !inspected?.runtime && ['COMPLETED','FAILED'].includes(s.state)) return prior;
      if (prior.profileId===profileId && !stale && !inspected?.runtime) {
        if (changedColoring(s,w))
          await prior.controller.changeColoring(w.settings.hardSurfaceColoring);
        return prior;
      }
      await prior.controller.retire(prior.runtime);
      tasks.delete(key(a)+taskId);
    }
    const candidates=[];
    const dirs=await fs.readdir(root,{withFileTypes:true}).catch(e=>{if(e.code!=='ENOENT') throw e;return [];});
    for (const d of dirs) {
      if (!d.isDirectory() || !isUuid(d.name) || taskId && d.name!==taskId) continue;
      const log=path.join(root,d.name,'master-ledger.jsonl');
      const stat=await fs.lstat(log).catch(e=>{if(e.code!=='ENOENT') throw e;});
      if (!stat) continue;
      guard(stat.isFile() && stat.nlink===1,'LEDGER_CORRUPT');
      const s=await createMasterLedger({projectDir,projectId,taskId:d.name,existingOnly:true}).state();
      guard(s.errorCode!=='LEDGER_CORRUPT','LEDGER_CORRUPT');
      candidates.push({s,at:Date.parse(s.createdAt)||stat.birthtimeMs});
    }
    saved=candidates.sort((x,y)=>y.at-x.at)[0]?.s;
    if (saved && !fresh && create && !create.taskId && !automatic && newChat(saved,await agentWorkspace(a.path)))
      return open(a,undefined,create,false,true);
    if (automatic || fresh) {
      // Start a separate ledger, keeping the prior project and all checkpoints intact.
      guard(!taskId && (!automatic || automatic.projectId===projectId),'SCOPE_DENIED');
      guard(!candidates.some(({s})=>s.activeOperationId || s.state==='RECOVERING' ||
        Object.values(s.externalEffects).some(e=>['unknown','intent','submitted'].includes(e.status))),'BUSY');
      if (saved && !['COMPLETED','FAILED','PAUSED','WAITING_USER'].includes(saved.state))
        guard(!saved.wakeQueue.some(w=>w.status==='claimed') && !Object.values(saved.turns).some(t=>!t.ended),'BUSY');
      saved=null;
    }
    if (!saved && taskId) guard(false,resuming?'SCOPE_DENIED':'NOT_FOUND');
    if (!saved && !create) return null;
    const w=await agentWorkspace(a.path,{initialize:!saved});
    check(a);
    guard(w.projectId===projectId,'SCOPE_DENIED');
    taskId=saved?.taskId??crypto.randomUUID();
    const hasArtwork=w.images.some(row=>row.primary && row.role==='source_image');
    if (automatic) guard(hasArtwork,'VISION_REQUIRED');
    const budget=structuredClone(saved?.meter.limit??(automatic?productionBudget(automatic):create?.budget??defaultBudget));
    // Select a mode once per task. Old ledgers predate this field and must
    // retain their exact settings, policy digests and spending authorization.
    const deliveryMode=automatic?.deliveryMode??w.settings.deliveryMode??defaultDeliveryMode;
    // Legacy manual clients echo their exact budget in master_plan. Their
    // explicit ceiling cannot enable a Tripo stage on the clay-only route.
    if (!saved && !create?.budget && deliveryMode==='assembled_clay') budget.maxTripoCalls=0;
    if (!saved && !create?.budget) {
      budget.maxAttemptsPerStage=w.settings.maxIterations;
      if (!automatic) budget.maxParallel=Math.max(budget.maxParallel,w.settings.concurrency);
    }
    // A zero host cap is reversible. A zero task budget or plan limit is not.
    if(!saved && tracks.maxCostMicros>0)
      budget.maxCostMicros=Math.min(automatic?budget.maxCostMicros:create?.budget?.maxCostMicros??tracks.maxCostMicros,tracks.maxCostMicros);
    guard(matchesDefinition('budget',budget));
    // Preserve the earlier manual protocol for clients explicitly requesting
    // BOM approval or analysis. Regular Master chat delegates production.
    const delegate=create?.confirmBeforeProduction!==true && create?.intent!=='analysis_only';
    const wholeRoles=w.wholeBottom?[...wholeViewOrder,'bottom']:wholeViewOrder;
    const policy=saved?.policy??(automatic?{
      automaticProduction:true,deliveryMode,requiredWholeRoles:wholeRoles,confirmEachStage,deliveryAuthorized:!confirmEachStage,allowExport:true,allowVetoed:false,intent:'production',
      feeAuthorized:budget.maxCostMicros>0 || budget.maxTripoCalls>0,confirmBeforeProduction:false,allowSkip:false,
    }:{deliveryMode,allowExport:true,allowVetoed:true,autoAdvance:delegate,confirmEachStage,...(delegate && hasArtwork && {requiredWholeRoles:wholeRoles}),
      deliveryAuthorized:delegate && !confirmEachStage,confirmBeforeProduction:create?.confirmBeforeProduction===true,
      feeAuthorized:create?.feeAuthorized??(api && budget.maxCostMicros>0),intent:create?.intent??'production'});
    const automaticRun=policy.automaticProduction===true && (policy.deliveryAuthorized===true || policy.confirmEachStage===true) && !saved?.forkScope;
    // Explicit budgets and legacy clients remain capped. The desktop
    // dialog chooses per build, while ordinary delegated chat runs through.
    const continuous=!saved && (automatic?automatic.continuous===true:delegate && !create?.budget);
    const taskSettings=saved?.settings??productionSettings(w.settings,automaticRun && budget.maxTripoCalls===0,deliveryMode);
    const ctx={projectId,taskId,projectDir,projectPath:a.path};
    const {runtime,caps,diagnostic}=inspected??await inspectRuntime(ctx);
    const summary={...diagnostic,track:caps?.track??tracks.master.track,
      cli:tracks.master.track==='cli'?tracks.master.id:null,model:caps?.model??null,visionTested:caps?.vision?.tested===true,
      isolationLevel:options.isolationLevel??'unavailable',projectGroupId:options.projectGroupId??tracks.projectGroupId};
    let latest=w;
    const inputs=inputsOf(w);
    const referenceBlocks=()=>latest.images.filter(i=>i.primary).slice(0,1).map(i=>imageBlock(i.data));
    // Segmentation inputs belong to part generation. Reviews only see the artwork.
    const partMasks=limit=>latest.images.filter(i=>i.role==='mask_ref').slice(0,limit)
      .map(i=>({block:imageBlock(i.data,'builder'),legend:i.instruction.slice(0,2000)}));
    const managedWorker=managed && !!runtime;
    let healthWarmup;
    // The explicit image authorization is local to this new task. In
    // particular it cannot enable paid Master, builder or reviewer calls.
    const imageApiLimitMicros=saved?saved.meter.imageApi?.limitMicros:
      automatic?.imageApiAuthorized===undefined?undefined:imageBudgetMicros(automatic);
    const cliImagesOnly=automaticRun && (imageApiLimitMicros??budget.maxCostMicros)===0;
    const review=options.review??(managedWorker?{capabilities:caps,renderViews:renderAuditViews,invoke:(request,signal)=>runApiAudit(route(tracks.master),
      request,signal,runtimeOptions)}:null);
    const workerOptions={...ctx,route:route(tracks.worker),assertCurrent:()=>check(a),cliImagesOnly,review,
      references:referenceBlocks,partMasks,runtimeOptions,callTripo:options.callTripo};
    const executors=typeof options.executors==='function'?options.executors(workerOptions):
      options.executors??(managedWorker?apiProduction(workerOptions):{});
    const backend=createMasterBackend({projectPath:a.path,assertCurrent:()=>check(a),executors,review,referenceBlocks});
    const skillStore=createProjectSkills({...ctx,projectGroupId:w.projectGroupId??summary.projectGroupId,
      mods:(await loadAllMods()).mods});
    summary.projectGroupId=skillStore.current();
    const controller=createMasterController({...ctx,...backend,skillStore,requireUserDelivery:!policy.deliveryAuthorized || !!policy.confirmEachStage,
      requireFinal:policy.deliveryMode==='assembled_clay' && policy.autoAdvance===true && !saved?.forkScope,
      queryEffect:options.queryEffect??(options.callTripo && (e=>options.callTripo('query_effect',
        {effectId:e.effectId,createdOpId:e.createdOpId,step:e.step}))),proportionSpec:w.proportionSpec,assetCategory:w.assetCategory,
      wholeRoles:policy.requiredWholeRoles??wholeRoles,
      ...(managedWorker && {accountApi:true,workerTrack:tracks.worker.track,prepareTicket:(job,s)=>{
        if(job.partId) job.part=s.bom.parts.find(p=>p.id===job.partId);
        if(job.stage==='coloring' && job.refineFrom && s.forkScope?.sequence[0]==='coloring') {
          job.localRepaint=true;
          job.roles=['front','left','right','back'];
        }
        if(job.kind==='mirror') job.parentId=s.bindings[job.dependencies.at(-2)]??s.activeBomId;
        if(job.stage==='part_design') job.roles=['design'];
        if(job.stage==='part_views') job.roles=['front','left','right','back'];
      },estimateJob:j=>j.kind==='audit_only'?{...backend.estimateJob(j),tokens:262144}:estimateWorkerJob(
        j.stage==='coloring' && saved?.forkScope?.sequence[0]==='coloring'?{...j,localRepaint:true}:j,
        taskSettings,tracks.worker.track)}),
      ...(options.estimateJob && {estimateJob:options.estimateJob}),
      inputs,track:summary.track,runtimeProfileId:profileId,settings:taskSettings,policy,budget,continuous,imageApiLimitMicros,
      tokenBudgetCheck:automatic?.tokenBudgetCheck,
      liveCostLimit:managed?async ()=>(await resolveTracks()).maxCostMicros:undefined,
      defaultApiFees:api && defaultApiMessage(saved),
      workspaceKey:w.workspaceKey,inputVersion:w.inputVersion,inputDigest:w.inputDigest,semanticDigest:w.semanticDigest,stamp:w.stamp,
      resolveInputs:hash=>latest.inputDigest===hash?inputsOf(latest):[],
      authorize:()=>key(a)===key(active()),onEntry:frame=>onEntry(a,frame),skills:options.skills,
      modelUpperBound:options.modelUpperBound??(managed && !api?s=>({tokens:Math.min(262144,
        Math.max(0,remainingQuota(s.meter,'tokens'))),costMicros:0}):undefined),estimatePlan:options.estimatePlan,
      checkDispatch:managedWorker?async (jobs,imagePolicy)=>{
        if(jobs.some(j=>j.kind==='produce' && ['part_design','whole_views','part_views'].includes(j.stage)))
          await productionImageChannel(imagePolicy);
      }:undefined,
      preflight:async s=>{
        if(managedWorker) {
          if (tracks.master.track==='cli' && !options.review) for (const role of ['audit','blind_audit']) {
            const audit=await createRouteRuntime({...route(tracks.master),role},runtimeOptions);
            try { guard((await audit.capabilities()).vision.tested,'VISION_REQUIRED'); }
            finally { await audit.close(); }
          }
          // The first Blender sample can take tens of seconds. Let it run
          // alongside planning, then revalidate the live runtime fingerprint
          // at dispatch, including when the warm-up failed.
          if (healthWarmup) {
            await healthWarmup;
            healthWarmup=undefined;
          }
          const health=await productionHealth();
          summary.isolationLevel=health.isolationLevel;
          guard(health.productionReady,health.code);
          if((await runtime.capabilities()).vision?.tested!==true) guard(false,'VISION_REQUIRED');
          if(managedWorker && !options.executors) {
            const worker=await createRouteRuntime({...route(tracks.worker),role:'builder'},runtimeOptions);
            try { guard((await worker.capabilities()).tools,'RUNTIME_INCOMPATIBLE'); }
            finally { await worker.close(); }
          }
        }
        const now=await runtime?.capabilities();
        guard(now?.vision?.tested && now.vision.input!=='none','VISION_REQUIRED');
        guard(executors?.produce && review,'RUNTIME_INCOMPATIBLE');
        return true;
      },
    });
    if (saved) {
      // Earlier hosts included the fee cap in the profile fingerprint.
      const sameRoute=saved.runtimeProfileId===profileId || [null,0,tracks.maxCostMicros,saved.meter.limit.maxCostMicros]
        .some(cap=>saved.runtimeProfileId===digest([tracks.master,tracks.worker,cap]));
      const changed=saved.runtimeProfileId?!sameRoute:saved.track!==summary.track;
      const recovered=changed && runtime && !['COMPLETED','FAILED'].includes(saved.state)?
        await controller.switchRuntime(runtime,{profileId}):await controller.recover();
      guard(digest(policy)===recovered.policyDigest && digest(saved.settings??w.settings)===recovered.settingsDigest,'LEDGER_CORRUPT');
      if (changedColoring(recovered,w))
        await controller.changeColoring(w.settings.hardSurfaceColoring);
    }
    const task={...ctx,profileId,controller,summary,runtime,async refresh(){latest=await agentWorkspace(a.path);check(a);return latest;}};
    if (automatic && managedWorker && !options.executors)
      task.prepareProduction=()=>{healthWarmup??=productionHealth().catch(()=>undefined);};
    tasks.set(key(a)+taskId,task);
    if (!current.has(key(a)) || !saved) current.set(key(a),taskId);
    if (saved) {
      const state=await controller.ledger.state();
      if (!['COMPLETED','FAILED','RECOVERING'].includes(state.state) && state.observedDigest!==w.inputDigest)
        await controller.deliverTrustedEvent({...ctxFor(task,state),source:'host'},{type:'InputChangeObserved',
          eventId:crypto.randomUUID(),expectedRevision:state.revision,observedDigest:w.inputDigest});
      // Preserve cold recovery, but leave a refreshed task's pending wake
      // for the explicit resume request and its session callbacks.
      else if (runtime && !resuming && !inspected && !(prior && !prior.runtime && !create) &&
        state.wakeQueue.some(w=>w.status==='pending')) kick(task);
    }
    return task;
  }
  function imageBlock(data,role='audit') {
    const info=imageInfo(data);
    const store=createPreviewStore(),scope={role,epoch:0,inputVersion:crypto.randomUUID()};
    return store.resolve(scope,'reference',store.issue(scope,'reference',data,info.sha256));
  }
  function start(task,context={}) {
    const {controller,runtime}=task;
    if (!runtime) {
      task.summary.lastError='RUNTIME_INCOMPATIBLE';
      return controller.ledger.state();
    }
    guard(!invalidated(task),'SCOPE_DENIED');
    if (options.legacyAdapter===true) context.legacyAdapter=(text,s)=>legacyMasterProposal(text,s,{enabled:true});
    return controller.wake(runtime,context).then(async s=>{
      if (s.state==='COMPLETED') await sessionMgr.syncActiveFromDiskIfChanged?.({broadcast:true});
      return s;
    });
  }
  // A Master event can finish its HTTP response before the scheduled turn
  // starts. Keep its library reserved across that gap and the entire turn.
  let scheduledTurns=0;
  function kick(task) {
    scheduledTurns++;
    setImmediate(async()=>{
      try { await start(task); }
      catch(e) { task.summary.lastError=publicError(e).code; }
      finally { scheduledTurns--; }
    });
  }
  function hasActiveTasks() {
    if (scheduledTurns) return true;
    for (const {controller} of tasks.values()) if (controller.hasActiveTasks()) return true;
    return false;
  }
  const ctxFor=(task,s)=>({source:'ui',trusted:true,role:'scheduler',turnId:crypto.randomUUID(),epoch:s.epoch,
    projectId:task.projectId,taskId:task.taskId,allowedActions:uiActions});
  async function post(a,body,auto=true) {
    const {type,taskId,eventId=crypto.randomUUID()}=body;
    guard(isUuid(eventId));
    const fields={
      UserMessageReceived:['message','locale','intent','confirmBeforeProduction','feeAuthorized','budget','autoProduction'],
      UserDecision:['gateId','decisionId','evidenceDigest','revision','option','scope','maxCostMicros','patch','tokenBudgetCheck'],
      InputChangeObserved:[],TaskForked:['parentTaskId','partIds','startStage','targetStage','reason','budget'],
      PostDeliveryRequested:[],
    };
    guard(Object.hasOwn(fields,type));
    only(body,['type','eventId','taskId',...fields[type]]);
    const message=type==='UserMessageReceived',fork=type==='TaskForked';
    if (message) {
      guard(matchesDefinition('message',body.message) && body.message.trim() &&
        [undefined,'zh-CN','en'].includes(body.locale) && [undefined,'production','analysis_only'].includes(body.intent));
      for (const k of ['feeAuthorized','confirmBeforeProduction']) guard(body[k]===undefined || typeof body[k]==='boolean');
    }
    if (body.autoProduction!==undefined) {
      only(body.autoProduction,['projectId','jobs','minutes','usd','tripo','confirmEachStage','continuous','imageUsd','imageApiAuthorized','tokenBudgetCheck','deliveryMode']);
      guard(body.autoProduction.continuous===undefined || typeof body.autoProduction.continuous==='boolean');
      guard(body.autoProduction.confirmEachStage===undefined || typeof body.autoProduction.confirmEachStage==='boolean');
      guard(message && !taskId && body.budget===undefined && body.feeAuthorized===undefined &&
        body.confirmBeforeProduction===undefined && body.intent===undefined && body.autoProduction.projectId===a.id &&
        productionBudget(body.autoProduction));
    }
    if (body.budget!==undefined) guard(matchesDefinition('budget',body.budget));
    if (!message && type!=='InputChangeObserved') guard(isUuid(fork?body.parentTaskId:taskId));
    if (fork) guard(taskId===undefined || taskId===body.parentTaskId,'SCOPE_DENIED');
    const task=await open(a,fork?body.parentTaskId:taskId,message?body:null);
    guard(task,'NOT_FOUND');
    const {controller}=task,s=await controller.ledger.state();
    const event={type,eventId,expectedRevision:s.revision,uiDigest:digest({...body,eventId})};
    if (!s.trustedEvents[eventId] && type!=='InputChangeObserved' && !['COMPLETED','FAILED'].includes(s.state)) {
      const actual=await task.refresh();
      if (actual.inputDigest!==s.observedDigest) {
        await controller.deliverTrustedEvent({...ctxFor(task,s),source:'host'},
          {type:'InputChangeObserved',eventId:crypto.randomUUID(),expectedRevision:s.revision,observedDigest:actual.inputDigest});
        if (message) return post(a,{...body,eventId},auto);
        guard(false,'INPUT_CHANGED');
      }
    }
    if (message) Object.assign(event,{text:body.message,change:true,locale:body.locale??'zh-CN',
      intent:body.intent??s.policy.intent,confirmBeforeProduction:body.confirmBeforeProduction??false});
    if (type==='InputChangeObserved') event.observedDigest=(await task.refresh()).inputDigest;
    if (type==='UserDecision') {
      const {option,revision,gateId,decisionId,evidenceDigest,scope,maxCostMicros,patch,tokenBudgetCheck}=body;
      guard(Number.isSafeInteger(revision) && isUuid(gateId) && (decisionId===null || isUuid(decisionId)) &&
        matchesDefinition('hash',evidenceDigest) && ['approve','reject','revise','resume','start_production'].includes(option));
      Object.assign(event,{expectedRevision:revision,authorizationId:crypto.randomUUID(),gateId,decisionId,evidenceDigest,
        option:option==='start_production'?'start':option,scope:scope??(option==='resume'?'resume':s.userGate?.kind),
        maxCostMicros,patch,tokenBudgetCheck,expiresAt:new Date(Date.now()+900000).toISOString()});
    }
    if (fork || type==='PostDeliveryRequested') {
      guard(s.state==='COMPLETED','INVALID_STATE');
      Object.assign(event,{deliveryDigest:s.published.digest,authorized:true});
    }
    if (fork) {
      const {partIds,reason}=body;
      guard(Array.isArray(partIds) && partIds.length>0 && new Set(partIds).size===partIds.length &&
        partIds.every(id=>s.plan.partIds.includes(id)) && (!reason || matchesDefinition('message',reason)),'SCOPE_DENIED');
      const live=await task.refresh();
      guard(live.inputDigest===s.inputDigest && live.archiveDigest===s.published.digest,'INPUT_CHANGED');
      const routes=partIds.map(id=>s.plan.routes[id]);
      const sequence=routes[0].slice(routes[0].indexOf(body.startStage??routes[0].at(-1)),
        routes[0].indexOf(body.targetStage??routes[0].at(-1))+1);
      guard(sequence.length && (!body.startStage || sequence[0]===body.startStage) &&
        routes.every(r=>sequence.every((k,i)=>r[r.indexOf(sequence[0])+i]===k)),'ROUTE_INVALID');
      const budget=body.budget??defaultBudget;
      Object.assign(event,{partIds,reason,sequence,
        budget:s.settings.deliveryMode==='assembled_clay'?{...budget,maxTripoCalls:0}:budget});
    }
    const result=await controller.deliverTrustedEvent(ctxFor(task,s),event);
    if (body.autoProduction && !result.replayed) task.prepareProduction?.();
    const target=fork?await open(a,result.taskId):task;
    if (fork && !result.replayed) current.set(key(a),result.taskId);
    if (auto && !result.replayed) kick(target);
    return {task:target,reply:{v:1,projectId:a.id,taskId:target.taskId,requestId:crypto.randomUUID(),action:null,...result}};
  }
  async function action(task,body) {
    only(body,['v','projectId','taskId','action','args','emergency','expectedRevision','revision','idempotencyKey']);
    const {controller}=task,s=await controller.ledger.state();
    guard(body.args===undefined || body.args && typeof body.args==='object' && !Array.isArray(body.args));
    const action=body.action,args={...body.args};
    guard(body.v===undefined || body.v===1,'UNSUPPORTED_VERSION');
    guard(body.projectId===undefined || body.projectId===task.projectId,'SCOPE_DENIED');
    guard(uiActions.includes(action) && (action!=='skill'||['list','read'].includes(args.op)),'SCOPE_DENIED');
    const emergency=body.emergency===true || args.emergency===true;
    guard(!emergency || action==='pause');
    if (action==='pause') {
      guard([undefined,true,false].includes(args.emergency) && [undefined,true,false].includes(body.emergency));
      delete args.emergency;
      if (emergency) args.mode='cancel';
      args.reason??=emergency?'Emergency stop':'User pause';
    }
    const req={v:1,projectId:task.projectId,taskId:task.taskId,action,args};
    if (['pause','export'].includes(action)) Object.assign(req,{idempotencyKey:body.idempotencyKey??crypto.randomUUID(),
      expectedRevision:emergency?s.revision:body.expectedRevision??body.revision??s.revision});
    const answer=await controller.handle(ctxFor(task,s),req);
    if (emergency && answer.ok && !answer.replayed) await kill?.(task.taskId);
    if (action==='status' && answer.ok) answer.runtimeSummary=task.summary;
    return answer;
  }
  async function subscribe(a,task,after,res) {
    const stream={res,key:key(a),after,taskId:task?.taskId,buffer:[]};
    streams.add(stream);
    res.on('close',()=>streams.delete(stream));
    try {
      const history=task?await task.controller.ledger.transaction(({s,entries})=>{
        guard(after<=s.lastSeq,'CURSOR_INVALID');
        return entries.slice(after).map(entry=>({projectId:a.id,taskId:task.taskId,entry,seq:entry.seq,
          revision:entry.revision,state:entry.state,hasGate:entry.hasGate,hasDecision:entry.hasDecision}));
      },{readOnly:true}):[];
      check(a);
      res.writeHead(200,{'Content-Type':'text/event-stream; charset=utf-8','Cache-Control':'no-cache, no-transform'});
      res.write(': connected\n\n');
      const buffered=stream.buffer;
      stream.buffer=null;
      for (const frame of [...history,...buffered]) send(stream,frame);
    } catch(e) {streams.delete(stream);throw e;}
  }
  let tail=Promise.resolve();
  function serial(fn) {
    const work=tail.then(fn);
    tail=work.catch(()=>{});
    return work;
  }
  async function handle(req,res,pathname,url,sendJson) {
    const respond=reply=>sendJson(reply.ok?200:MASTER_ERROR_CODES[reply.error.code]?.http??500,safeUi(reply));
    try {
      guard(['127.0.0.1','::1','::ffff:127.0.0.1'].includes(req.socket.remoteAddress) && sameOrigin(req) &&
        (!req.headers.origin || req.headers.origin==='http://'+req.headers.host) &&
        req.headers['sec-fetch-site']!=='cross-site','FORBIDDEN');
      const a=active();
      guard(a?.id && a.path,'NOT_FOUND');
      const op=pathname.slice('/api/master/'.length);
      if (['event','action'].includes(op)) {
        guard(req.method==='POST' && /^application\/json(?:\s*;|$)/i.test(req.headers['content-type']??''));
        let body;
        try { body=parseFrame(await readBodyBuffer(req,256*1024)); } catch {guard(false);}
        guard(body && typeof body==='object' && !Array.isArray(body));
        if (op==='event') return respond((await serial(()=>post(a,body))).reply);
        const task=await serial(()=>open(a,body.taskId));
        guard(task,'NOT_FOUND');
        return respond(await action(task,body));
      }
      guard(req.method==='GET' && (['events','status'].includes(op) || op.startsWith('preview/')),'NOT_FOUND');
      const params=url.searchParams;
      const taskId=params.get('taskId')??undefined;
      const cursor=value=>{
        guard(/^(0|[1-9]\d*)$/.test(value) && Number.isSafeInteger(Number(value)),'CURSOR_INVALID');
        return Number(value);
      };
      const afterSeq=cursor(params.get('afterSeq')??req.headers['last-event-id']??0);
      const limit=cursor(params.get('limit')??32);
      guard(limit>=1 && limit<=100,'CURSOR_INVALID');
      guard([...params.keys()].every(k=>['taskId','afterSeq','limit'].includes(k) && params.getAll(k).length===1));
      const task=await serial(()=>open(a,taskId));
      if (op==='events') return await subscribe(a,task,afterSeq,res);
      if (op==='status') {
        if (!task) return respond({ok:true,projectId:a.id,taskId:null,data:null});
        return respond(await action(task,{action:'status',args:{afterSeq,limit}}));
      }
      const blobId=op.slice(8);
      guard(task && taskId && isUuid(blobId),'NOT_FOUND');
      const {mime,bytes}=await task.controller.preview(blobId);
      check(a);
      res.writeHead(200,{'Content-Type':mime,'Cache-Control':'no-store','X-Content-Type-Options':'nosniff'});
      res.end(bytes);
    } catch (e) {
      if (res.headersSent) return res.end();
      respond({v:1,ok:false,action:null,requestId:crypto.randomUUID(),revision:null,seq:null,replayed:false,error:publicError(e)});
    }
  }
  async function traceContext(a,inputVersion) {
    const task=tasks.get(key(a)+current.get(key(a)));
    if (!task) return {};
    const {ledger}=task.controller;
    const s=await ledger.state();
    if (s.inputVersion!==inputVersion) return {};
    guard(s.errorCode!=='LEDGER_CORRUPT','LEDGER_CORRUPT');
    // Before a plan exists the clock and pause state are already meaningful,
    // but there are no verified checkpoint bindings to apply to history.
    const binding=s.plan && s.activeBomId
      ? await withProjectTransaction({projectDir:task.projectDir},tx=>bindingContext(tx,s)) : undefined;
    return {binding,state:s,clock:ledger.activitySnapshot(s),serverNow:Date.now()};
  }
  async function bindings(a,inputVersion) {
    return (await traceContext(a,inputVersion)).binding;
  }
  async function external({projectId,taskId,action,args,turnId,checkAuthorization}) {
    const a=active();
    guard(projectId===a?.id,'SCOPE_DENIED');
    const task=await serial(()=>open(a,taskId));
    guard(task,'NOT_FOUND');
    const {epoch}=await task.controller.ledger.state();
    checkAuthorization();
    const reply=await task.controller.handle({projectId,taskId:task.taskId,role:'scheduler',source:'mcp',
      epoch,turnId,action,checkAuthorization},args);
    checkAuthorization();
    if (reply.ok && action==='advance') void task.controller.wake(null).catch(e=>{task.summary.lastError=publicError(e).code;});
    return reply;
  }
  return {handle,start,bindings,traceContext,external,hasActiveTasks,open:(a,id)=>serial(()=>open(a,id,null,true)),
    cancel:task=>action(task,{action:'pause',emergency:true}),submit:(a,b)=>serial(()=>post(a,b,false)),
    refine:(a,spec,message,locale)=>serial(async()=>{
      const task=await open(a);
      guard(task,'NOT_FOUND');
      const s=await task.controller.ledger.state();
      if (s.state==='COMPLETED') {
        const source=s.heads[spec.checkpointId];
        guard(source?.partId && source.passed && (!spec.partId || spec.partId===source.partId) &&
          s.bindings[source.partId+':'+source.stage]===source.id,'SCOPE_DENIED');
        return post(a,{type:'TaskForked',parentTaskId:task.taskId,partIds:[source.partId],
          startStage:source.stage,targetStage:spec.sequence.at(-1),reason:message},false);
      }
      guard(s.forkScope && s.historyRef.start.some(h=>h.id===spec.checkpointId) &&
        s.forkScope.sequence.join()===spec.sequence.join(),'SCOPE_DENIED');
      return post(a,{type:'UserMessageReceived',message,locale},false);
    }),close(){
    for (const {res} of streams) res.end();
    for (const {runtime,controller} of tasks.values()) void controller.retire(runtime);
  }};
}

export function createAgySessionManager({sessionMgr, masterOptions={}, appRoot = defaultAppRoot, getServerOrigin = null, onTaskFinished, callTripo} = {}) {
  const sseClients = new Set();
  let loadedProjectId = '';
  let loadedProjectDir = '';
  let masterSession = defaultEmptyStageSession('master');
  let sessions = createEmptySessionsMap();
  let dispatches = [];
  let masterRun = null; // { child, aborted, goalMode, goalRound, maxGoalRounds, freshWorkers }
  let workerRun = null; // { stage, dispatchId, child, aborted, loopMode }

  async function discoverExistingWorkFiles(projectDir, graph, targetNodeIds = []) {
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
      if (sc) {
        const scDir = path.join(workDir, `score_${sc.id}`);
        if (fsSync.existsSync(scDir)) {
          try {
            const entries = await fs.readdir(scDir);
            const pngs = entries.filter(f => /\.png$/i.test(f));
            const boards = pngs.filter(f => /board/i.test(f));
            const pool = boards.length ? boards : pngs;
            let bestFile = '';
            let bestMtime = -1;
            for (const fname of pool) {
              const full = path.join(scDir, fname);
              const st = await fs.stat(full).catch(() => null);
              if (st?.isFile() && st.mtimeMs >= bestMtime) {
                bestMtime = st.mtimeMs;
                bestFile = full;
              }
            }
            if (bestFile) entry.latestBoardPath = bestFile.replace(/\\/g, '/');
          } catch {
            // ignore missing score folder
          }
        }
      }
      out[mn.id] = entry;
    }
    const designNodes = (graph.nodes || []).filter(
      n => n.type === 'part_design' && (!idSet || idSet.has(n.id))
    );
    for (const pd of designNodes) {
      const candidates = [
        path.join(workDir, 'graph_inputs', `${pd.id}_latest_split_audit_board.png`),
        path.join(workDir, `split_audit_${pd.id}`, `${pd.id}_split_audit_board.png`),
      ];
      const existingBoard = candidates.find(fp => fsSync.existsSync(fp)) || '';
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
      const candidates = [
        path.join(workDir, 'graph_inputs', `${vn.id}_latest_views_audit_board.png`),
        path.join(workDir, `views_audit_${vn.id}`, `${vn.id}_views_audit_board.png`),
      ];
      const existingBoard = candidates.find(fp => fsSync.existsSync(fp)) || '';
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

  callTripo??=masterOptions.callTripo;
  const masterHost=createMasterHost({sessionMgr,broadcast:broadcastEvent,options:{...masterOptions,callTripo},
    kill:async taskId=>{
      if (masterRun?.taskId===taskId) await stopRunProcesses(masterRun);
      await masterOptions.killTree?.(taskId);
    }});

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
    const topLevel = !masterRun;
    if (workerRun || (masterRun && (master || masterRun.blenderAgent || params.dispatchedBy !== 'master' || masterRun.aborted))) {
      throw conflict('Another agy session is already running. / 已有会话正在运行。');
    }
    const active = sessionMgr?.getState?.()?.active;
    const run = {key: projectKey(active), child: null, aborted: false, stage: params.stage || kind, loopMode: kind === 'loop'};
    if (master) {
      run.blenderAgent = params.blenderAgent === true;
      run.startedAt = new Date().toISOString();
      run.activeNodes = new Map();
      masterRun = run;
    } else workerRun = run;
    try {
      await ensureProjectSessionsLoaded();
      assertRunCurrent(run);
      const result = await execute(params, {...active});
      // Notify once per top-level request, never per dispatch, iteration or SSE client.
      if (topLevel && !run.aborted && result?.ok !== false && run.key === projectKey(sessionMgr?.getState?.()?.active)) {
        const status = result?.goalStatus ?? (result?.passed === false ? 'max_rounds' : 'completed');
        try { onTaskFinished?.(status, params.locale); } catch { /* Desktop feedback is best effort. */ }
      }
      return result;
    } finally {
      if (master) masterRun = null;
      else workerRun = null;
    }
  }

  function trackActiveNode(run, node, part) {
    const key = node.partId || '__main__';
    // Each invocation owns a fresh object, so late cleanup cannot remove a newer turn.
    run.activeNodes.set(key,node);
    if (part) part.activeRole = node.role;
    return () => {
      if (run.activeNodes.get(key) !== node) return;
      run.activeNodes.delete(key);
      if (part) delete part.activeRole;
    };
  }

  const runMasterSession = (params = {}) => withRunSlot('master', params, executeMaster);
  const runStageSession = (params = {}) => withRunSlot('worker', params, executeStage);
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
    partDraft = null,
    agent = null,
  }) {
    const agyBin = agent?.bin || await findAgyCliExecutable();
    const imageCli = agent?.configuredImages ? 'configured' : agent?.id ?? (['split','views'].includes(stageId) ? 'antigravity' : null);
    // Controlled roles only run through createRouteRuntime.
    guard(!extraEnv?.MORPHOGEM_AGENT_ROLE && !extraEnv?.MORPHOGEM_BLIND_CRITIC,'RUNTIME_INCOMPATIBLE');
    const useImages = ['configured','codex','antigravity'].includes(imageCli);
    if (useImages) {
      const imageTool = path.join(appRoot,'scripts','agent-image.mjs');
      prompt += `\nFor EVERY AI image generation (including splits, designs and views), use ONLY node "${imageTool}" ${imageCli} request.json, not your own image tool or API. Write a JSON file next to the desired output: {"prompt":"visual instructions for one image","references":["relative/path/to/source.png"],"output":"new-name.png"}. References resolve relative to request.json; use [] for text-only. Use a fresh output filename. This command handles the configured image channels and quota fallback. On failure report the error, never retry automatically. Inspect the resulting PNG before using it.`;
    }
    const external = !agent || agent.id==='antigravity' ? null : partDraft
      ? workerInvocation(agent,prompt,{convId,workspace:extraEnv.MORPHOGEM_AGENT_DIR})
      : agentInvocation(agent,prompt);
    const redact = text => agent?.secret ? text.replaceAll(agent.secret.value,'[redacted]') : text;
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

    const cliArgs = ['--input-format', 'stream-json', '--output-format', 'stream-json'];
    if (convId) cliArgs.push('--conversation', convId);
    if (autoApprove) cliArgs.push('--dangerously-skip-permissions');
    if (model) cliArgs.push('--model', model);
    if (effort && !modelEffort(model)) cliArgs.push('--effort', effort);
    if (timeoutSec > 0) cliArgs.push('--print-timeout', `${timeoutSec}s`);
    cliArgs.push('--add-dir', appRoot);
    if (path.resolve(projectDir) !== path.resolve(appRoot)) cliArgs.push('--add-dir', projectDir);

    const originUrl = typeof getServerOrigin === 'function' ? String(getServerOrigin() || '').trim() : '';
    const childEnv = agent ? agentEnvironment(agent,process.env) : {...process.env};
    const imageTurn = useImages ? path.join(productionTempRoot(),`mg-turn-${crypto.randomUUID()}`) : null;
    if (imageTurn) {
      childEnv.MORPHOGEM_IMAGE_TURN = imageTurn;
      childEnv.MORPHOGEM_IMAGE_ROOT = projectDir;
      childEnv.MORPHOGEM_IMAGE_BIN = agyBin;
      childEnv.MORPHOGEM_IMAGE_CLI = imageCli;
    }
    if (originUrl) childEnv.MORPHOGEM_ORIGIN = originUrl;
    if (extraEnv && typeof extraEnv === 'object') {
      for (const [k, v] of Object.entries(extraEnv)) {
        if (v !== undefined && v !== null) childEnv[k] = String(v);
      }
    }

    const spec = buildSpawnSpec(agyBin, external?.args || cliArgs, {
      cwd: partDraft || (external && extraEnv?.MORPHOGEM_AGENT_DIR) || projectDir,
      detached: Boolean(partDraft && process.platform !== 'win32'),
      ...(external && timeoutSec > 0 ? {timeout:timeoutSec*1000} : {}),
      stdio: ['pipe', 'pipe', 'pipe'],
      env: childEnv,
    }, agent?.id);

    const isMaster = stageId === 'master';
    const run = isMaster ? masterRun : workerRun;
    assertRunCurrent(run);
    const child = spawn(spec.command, spec.args, spec.options);
    if (partDraft) (run.partChildren ??= new Set()).add(child);
    else run.child = child;

    const sess = partDraft ? defaultEmptyStageSession(stageId) : getSessionObj(stageId);
    let stdoutBuf = '';
    let stderrText = '';
    let accumulatedResp = '';
    let finalResult = null;

    const handleNdjsonLine = line => {
      const trimmed = redact(line.trim());
      if (!trimmed) return;
      let evt;
      try {
        evt = JSON.parse(trimmed);
      } catch {
        if (partDraft) return;
        appendSessionLog(stageId, {kind: 'system', text: trimmed});
        broadcastEvent('text-delta', {stage: stageId, dispatchId, text: `${trimmed}\n`});
        return;
      }

      // Part conversations are isolated: their deltas, tool counters and
      // conversation IDs must never replace the master's live chat state.
      if (partDraft && evt?.event !== 'result') {
        const cid = evt?.conversation_id || evt?.init?.conversation_id || evt?.step_update?.conversation_id;
        if (cid) sess.conversationId = cid;
        if (evt?.step_update?.tool_name && !extraEnv.MORPHOGEM_PART_ID) run.activity = String(evt.step_update.tool_name).slice(0,100);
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
          if (isMaster && run.blenderAgent) run.activity = `${tName} · ${tState}`.slice(0,120);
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
      if (external) {
        if (stdoutBuf.length > 4 * 1024 * 1024) child.kill();
        return;
      }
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

    const payload = external ? (external.stdin || '') : JSON.stringify({event: 'user', message: {content: prompt}}) + '\n';
    let inputError;
    child.stdin.on('error', err => { inputError = err; });
    child.stdin.end(payload, 'utf8');

    const exitCode = await new Promise((resolve, reject) => {
      child.on('error', err => reject(err));
      child.on('close', code => resolve(code ?? 1));
    }).finally(()=>{
      run.partChildren?.delete(child);
      return imageTurn && fs.rm(imageTurn,{recursive:true,force:true}).catch(()=>{});
    });

    if (external) {
      const output = redact(stdoutBuf.trim());
      const {response,conversationId} = external.parse ? external.parse(output) : {response:output};
      if (partDraft && conversationId) sess.conversationId = conversationId;
      if (exitCode === 0 && response) {
        finalResult = {status:'SUCCESS',response};
        if (!partDraft) {
          appendSessionLog(stageId, {kind:'text',text:trimText(response)});
          broadcastEvent('text-delta', {stage:stageId,dispatchId,text:trimText(response)});
        }
      }
    } else if (stdoutBuf.trim()) {
      handleNdjsonLine(stdoutBuf);
    }
    const slotAfter = isMaster ? masterRun : workerRun;
    if (slotAfter && slotAfter.child === child) {
      slotAfter.child = null;
    }

    assertRunCurrent(run);
    if (exitCode !== 0 || inputError) {
      if (agent?.secret) throw Error(`${agent.id} CLI failed (${exitCode}). Check the CLI and channel settings.`);
      throw Error(finalResult?.error || stderrText.trim() || inputError?.message || `${agent?.id || 'agy'} CLI exited with code ${exitCode}`);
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

  function evaluateGoalGroundTruth(graphSummary, runDispatches = [], {intentStage = null, targetNodeIds = [], userMessage = '', live2dTargets = []} = {}) {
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

    // The views worker also produces avatars. Check the original pairs even
    // if a worker removed a node, and keep unrelated 3D audits out of scope.
    if (live2dTargets.length) {
      const missing = live2dTargets.filter(id => !graphSummary.nodes.some(n =>
        n.id === id && (n.type === 'live2d_layers' || n.type === 'live2d_rig') && n.ready));
      if (missing.length) {
        return {okToComplete: false, reason: `Live2D: register current layers and rig for ${missing.join(', ')} via register-live2d.`};
      }
      if (targetNodeIds.length && [...touchedIds].every(id => live2dTargets.includes(id))) return {okToComplete: true};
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
    blenderAgent = false,
    resumeTaskId,
    autoProduction,
    feeAuthorized,
    refinement = null,
    intentStage = null,
    targetNodeIds = null,
    userMessage = '',
    forceNewSession = false,
    locale = 'zh-CN',
    model = '',
    effort = '',
    goalMode,
    maxGoalRounds,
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

    if (await recoverProjectPublication(active.path,active.id))
      await sessionMgr.syncActiveFromDiskIfChanged?.({broadcast:true,force:true});
    const validIntent = AGY_STAGE_IDS.includes(intentStage) ? intentStage : null;
    const validTargets = Array.isArray(targetNodeIds) ? targetNodeIds.filter(Boolean) : [];
    let trimmedMsg = String(userMessage || '').trim();
    const isGoal = blenderAgent === true ? goalMode !== false : Boolean(goalMode);
    let clampedMaxRounds = isGoal ? Math.max(1, Math.min(20, Math.round(Number(maxGoalRounds) || (blenderAgent === true ? 12 : 8)))) : 1;
    const isFreshWorkers = freshWorkers !== false;

    blenderAgent = blenderAgent === true;
    const resuming=resumeTaskId!==undefined;
    if (autoProduction!==undefined) guard(blenderAgent && !resuming && !refinement && isGoal &&
      autoProduction?.projectId===active.id && productionBudget(autoProduction));
    if (resuming && (!blenderAgent || !isUuid(resumeTaskId) || refinement))
      throw Object.assign(Error('Invalid master task resume request'),{statusCode:400,code:'INVALID_REQUEST'});
    if (blenderAgent && (intentStage || validTargets.length || (!resuming && !trimmedMsg))) {
      throw Object.assign(Error('Blender Agent requires a free-form master message without node targets.'), {statusCode:400});
    }
    if (refinement && (!blenderAgent || !isGoal || refinement.projectId !== active.id || typeof refinement !== 'object')) {
      throw Object.assign(Error('本次优化与当前工程不匹配 / Invalid refinement context'), {statusCode:409});
    }
    let resumeTask;
    if (resuming) {
      resumeTask=await masterHost.open(active,resumeTaskId,undefined,true);
      guard(resumeTask?.projectId===active.id && resumeTask.taskId===resumeTaskId,'SCOPE_DENIED');
      const state=await resumeTask.controller.ledger.state();
      assertRunCurrent(masterRun);
      const pending=state.wakeQueue.find(w=>w.status==='pending');
      if (!pending || ['COMPLETED','FAILED'].includes(state.state)) {
        const goalStatus=state.state==='COMPLETED'?'completed':state.state==='FAILED'?'error':
          ['WAITING_USER','PAUSING','PAUSED'].includes(state.state)?'waiting_user':
          masterSession.taskId===resumeTaskId && masterSession.goalStatus || 'stalled';
        return {ok:true,stage:'master',session:masterSession,dispatches,graphSummary:await readGraphSummaryForPath(active.path),
          goalMode:isGoal,goalRoundsRan:0,goalStatus,projectId:active.id,taskId:resumeTaskId,taskState:state.state};
      }
      const original=state.messages?.[pending.eventId];
      trimmedMsg=original?.text??'';
      locale=original?.locale??locale;
    }
    if (!resuming && forceNewSession) masterSession = defaultEmptyStageSession('master');
    if (refinement || masterSession.refining) masterSession.conversationId = '';
    masterSession.refining = Boolean(refinement);
    // Do not leak a node scheduler conversation into direct modeling, or vice versa.
    if (Boolean(masterSession.blenderAgent) !== blenderAgent || (blenderAgent && !masterSession.schedulerOnly)) masterSession.conversationId = '';
    masterSession.schedulerOnly = blenderAgent;
    masterSession.blenderAgent = blenderAgent;

    masterSession.status = 'running';
    masterSession.lastError = '';
    masterSession.targetNodeIds = validTargets;
    masterSession.lastRunAt = new Date().toISOString();

    const intentLabel = validIntent
      ? (locale === 'en'
          ? (AGY_SESSION_STAGES.find(s => s.id === validIntent)?.en || validIntent)
          : (AGY_SESSION_STAGES.find(s => s.id === validIntent)?.zh || validIntent))
      : '';
    if (!resuming) appendSessionLog('master', {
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
    delete masterSession.goalStatus;
    async function completeMaster() {
      masterSession.status = 'completed';
      masterSession.goalStatus = goalStatus;
      if (blenderAgent) masterSession.traceStatus = goalStatus === 'tripo_auth_required' ? 'waiting_user' : goalStatus;
      const graphSummary = await readGraphSummaryForPath(active.path);
      if (isGoal) {
        masterRun.goalMode = false;
        broadcastEvent('goal-round', {round:goalRoundsRan, maxGoalRounds:clampedMaxRounds, goalStatus, freshWorkers:isFreshWorkers});
      }
      await persistSessions();
      const result = {stage:'master',session:masterSession,dispatches,graphSummary,goalMode:isGoal,goalRoundsRan,goalStatus,
        ...(blenderAgent && {projectId:active.id,taskId:masterRun.taskId})};
      broadcastEvent('run-complete',result);
      return {ok:true,...result};
    }

    try {
      const sysCfg = await readSystemSettings();
      const agent=blenderAgent?null:await activeAgent(findAgyCliExecutable,'master',false);

      const legacy = resolveEffectiveAgyModelConfig(sysCfg, 'master', {model, effort});
      const {model: effModel, effort: effEffort} = resolveTurnModel(agent, legacy);
      if (agent && masterSession.agentIdentity !== agent.identity) {
        masterSession.conversationId = '';
        masterSession.agentIdentity = agent.identity;
      }
      masterSession.lastCli = agent?.id || 'antigravity';
      masterSession.lastModel = effModel;
      masterSession.lastEffort = effEffort;
      const autoApprove = sysCfg.agyAutoApprove !== false;
      const timeoutSec = Number.isFinite(Number(sysCfg.agyTimeoutSec)) ? Number(sysCfg.agyTimeoutSec) : 0;

      const direct = blenderAgent ? await createBlenderRun({projectPath:active.path, projectDir, appRoot,bindings:v=>masterHost.bindings(active,v),
        userMessage:trimmedMsg, locale, refinement, callTripo, assertCurrent:() => assertRunCurrent(masterRun)}) : null;
      if (direct) {
        masterRun.workspaceKey = direct.workspaceKey;
        masterRun.traceRun = direct.run;
        masterRun.traceBase = refinement?.checkpointId || '';
        masterSession.traceStatus = 'running';
        masterSession.traceKey = direct.workspaceKey;
      }
      if (direct && masterSession.agentDir !== direct.env.MORPHOGEM_AGENT_DIR) {
        masterSession.conversationId = '';
        masterSession.agentDir = direct.env.MORPHOGEM_AGENT_DIR;
      }
      const common = {stageId:'master',projectDir,locale,model:effModel,effort:effEffort,autoApprove,timeoutSec,agent};
      if (direct) {
        const clear=trackActiveNode(masterRun,{partId:'',partName:'',role:'scheduler',stage:'scheduler',
          startedAt:new Date().toISOString(),runId:direct.run,headId:masterRun.traceBase});
        try {
          masterSession.lastPrompt=direct.schedulerPrompt(1,clampedMaxRounds);
          const {task}=resumeTask?{task:resumeTask}:refinement ? await masterHost.refine(active,direct.refinement,trimmedMsg,locale) :
            await masterHost.submit(active,{type:'UserMessageReceived',message:trimmedMsg,locale,
              ...(autoProduction && {autoProduction}),
              ...(feeAuthorized!==undefined && {feeAuthorized})});
          masterSession.taskId=masterRun.taskId=task.taskId;
          masterRun.cancelTask=()=>masterHost.cancel(task);
          assertRunCurrent(masterRun);
          if (task.summary.model) {
            masterSession.lastCli=task.summary.cli??task.summary.track;
            masterSession.lastModel=task.summary.model;
          }
          const state=await task.controller.ledger.state();
          const continuous=state.meter.continuous && isGoal && !refinement;
          if (continuous) {
            clampedMaxRounds=masterRun.maxGoalRounds=null;
          } else if (state.policy?.automaticProduction && isGoal && !refinement && maxGoalRounds===undefined) {
            clampedMaxRounds=masterRun.maxGoalRounds=state.meter.limit.maxDecisionTurns;
          }
          if (refinement) guard(state.forkScope &&
            state.forkScope.sequence.join()===direct.refinement.sequence.join(),'SCOPE_DENIED');
          masterSession.lastPrompt=direct.schedulerPrompt(1,clampedMaxRounds??'unlimited',{revision:state.revision,target:state.target,
            budget:await task.controller.effectiveMeter(state),decision:state.pendingDecision,allowed:state.pendingDecision?.allowed});
          if (!task.runtime && callTripo && !state.settings.localModelingOnly && !refinement && !state.forkScope && !state.activeBomId) {
            const batch=await detectResumableParallelBatch(direct.env.MORPHOGEM_AGENT_DIR,state.settings);
            if (batch && [...batch.plans.values()].some(p=>p.sequence[0]?.startsWith('tripo_')))
              await ensureTripoReady({callTripo});
          }
          let logStart=masterSession.logs.length,awaitingProbe=false;
          let settled=await masterHost.start(task,{maxTurns:clampedMaxRounds,resumeProbe:resuming,
            messages:[{role:'user',content:[{type:'text',text:masterSession.lastPrompt}]}],
            onTurn:end=>{
              assertRunCurrent(masterRun);
              masterSession.turnCount++;
              masterRun.goalRound=++goalRoundsRan;
              if (end.type==='error' && end.committed) {
                appendSessionLog('master',{kind:'system',text:locale==='en'?
                  'The CLI stopped after the host accepted the action. MorphoGem will continue from the saved task.':
                  'CLI 在操作确认后中断，MorphoGem 将从已保存的任务继续。'});
                return;
              }
              if (end.type==='error' && end.code==='RUNTIME_INCOMPATIBLE' && end.awaitingProbe) {
                awaitingProbe=true;
                return;
              }
              if(end.type==='error') guard(false,end.code);
              const reply=masterSession.lastResponse=trimText(end.result?.text||'');
              if (reply.trim() && !masterSession.logs.slice(logStart).some(e=>e.kind==='text' && e.text===reply))
                appendSessionLog('master',{kind:'text',text:reply});
              logStart=masterSession.logs.length;
            }});
          assertRunCurrent(masterRun);
          // A standalone export can finish this chat request without publishing
          // the production task. Only report operations accepted during this run.
          const exports=Object.values(settled.operations).filter(op=>op.exportId && !state.operations[op.operationId]);
          let exported=false;
          if (exports.length) {
            await task.controller.waitForExports();
            assertRunCurrent(masterRun);
            settled=await task.controller.ledger.state();
            const results=exports.map(op=>settled.operations[op.operationId]);
            exported=results.every(op=>op.state==='succeeded') && state.revision===settled.revision &&
              !settled.activeOperationId && !settled.userGate && ['IDLE','READY','DECISION'].includes(settled.state);
            for (const op of results) {
              const summary=op.state==='succeeded' ? ['Exported / 已导出 '+op.exportId,...op.items.map(item=>
                [item.id,item.files.map(f=>'.'+f.format).join(', '),item.passed?'':'Below target / 未达标',
                  item.hardVeto?'Vetoed / 已否决':''].filter(Boolean).join(' · '))].join('\n') :
                'Export failed / 导出失败 '+op.exportId;
              appendSessionLog('master',{kind:'system',text:summary});
              masterSession.lastResponse=trimText([masterSession.lastResponse,summary].filter(Boolean).join('\n'));
            }
          }
          goalStatus=(settled.state==='COMPLETED' && Boolean(settled.published?.digest))?'completed':
            ['WAITING_USER','PAUSING','PAUSED'].includes(settled.state)?'waiting_user':exported?'exported':
            !task.runtime || awaitingProbe?'runtime_incompatible':
            !isGoal?'single_turn':!continuous && goalRoundsRan>=clampedMaxRounds?'max_rounds':'stalled';
          if (goalStatus==='runtime_incompatible') {
            const untested=task.summary.capabilityStatus==='untested';
            const reason=task.summary.reason||'Unverified CLI role';
            masterSession.lastError=awaitingProbe?(locale==='en'?
              'RUNTIME_INCOMPATIBLE · The CLI stopped before planning. Probe and continue to resume the original request.':
              'RUNTIME_INCOMPATIBLE · CLI 在制订计划前中断。请点击「一键实测并继续」恢复原指令。'):locale==='en'?
              (untested?'The private CLI MCP handshake has not been tested.':'CLI role disabled ('+reason+').')+
              ' Run the MCP test in the chat panel or CLI · API Keys.':
              (untested?'尚未完成 CLI 私有 MCP 握手体检。':'CLI 角色已禁用（'+reason+'）。')+
              '请在对话面板或「CLI · API Keys」执行实测。';
            appendSessionLog('master',{kind:'error',text:masterSession.lastError});
          }
          await sessionMgr?.syncActiveFromDiskIfChanged?.({broadcast:true});
          return await completeMaster();
        } finally { clear(); }
      }
      let live2dTargets = [];
      for (let round = 1; round <= clampedMaxRounds; round++) {
        assertRunCurrent(masterRun);
        masterSession.lastResponse = '';
        const dispatchesBeforeRound = allRunDispatches.length;
        masterRun.goalRound = round;
        masterRun.activity = '';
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
        if (round === 1 && validIntent === 'views') {
          live2dTargets = selectAgyStageExecution(ensureNodeGraph(latestProj), validTargets, 'views').targets
            .filter(n => n.type === 'live2d_layers' || n.type === 'live2d_rig').map(n => n.id);
        }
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
        });
        masterSession.lastPrompt = trimText(prompt);

        const turn=await runSingleAgyTurn({...common,prompt,convId:masterSession.conversationId,
          extraEnv:{MORPHOGEM_FRESH_WORKERS:isFreshWorkers?'1':'0'}});
        masterSession.turnCount++;
        await sessionMgr?.syncActiveFromDiskIfChanged?.({broadcast:true});
        assertRunCurrent(masterRun);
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
            live2dTargets,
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

      return await completeMaster();
    } catch (err) {
      if (err instanceof TripoPausedError || ['TRIPO_AUTH_REQUIRED','TRIPO_UNAVAILABLE'].includes(err?.code)) {
        assertRunCurrent(masterRun);
        goalStatus = 'tripo_auth_required';
        appendSessionLog('master',{kind:'system',text:locale === 'en'
          ? 'TRIPO_AUTH_REQUIRED · Open the Tripo workspace, start the local service and sign in. Send “continue” to resume from saved checkpoints.'
          : 'TRIPO_AUTH_REQUIRED · 请打开 Tripo 工作区，启动本地服务并登录，然后发送“继续”从已保存的检查点续跑。'});
        return completeMaster();
      }
      const isAbort = err?.code === 'AGY_ABORTED';
      masterSession.status = isAbort ? 'aborted' : 'error';
      if (blenderAgent) masterSession.traceStatus = masterSession.status;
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

    const diskBytes = await fs.readFile(active.path);
    const {project} = await unpackProject(diskBytes);
    const g = ensureNodeGraph(project);
    const explicitStage = AGY_STAGE_IDS.includes(stage) ? stage : null;
    const selection = selectAgyStageExecution(g, targetNodeIds, explicitStage);
    const activeStage = explicitStage || selection.stage;
    const chosenTargetIds = selection.targets.map(t => t.id);
    const lockInfo = computeLockedNodesForStage(g, activeStage, chosenTargetIds.length ? chosenTargetIds : targetNodeIds);
    const projectDir = active.directory || path.dirname(active.path);

    const effectiveForceNew = reuseSession === true
      ? false
      : Boolean(
          forceNewSession === true ||
          freshSession === true ||
          withinLoop === true ||
          (dispatchedBy === 'master' && freshSession !== false)
        );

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
      text: locale === 'en'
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
        progress: locale === 'en'
          ? `[${activeStage}] Worker exporting inputs & running agy CLI...`
          : `[${activeStage}] 子会话正在导出工程输入并连接 agy CLI…`,
      });
      assertRunCurrent(workerRun);
      broadcastEvent('dispatch-start', {stage: activeStage, dispatchId, dispatch: dispatchRec});
      broadcastEvent('session-state', {stage: activeStage, dispatchId, session: sess});
      const inputsDir = path.join(projectDir, 'work', 'graph_inputs');
      const exportedInputs = await exportInputsForProject(active.path, inputsDir);

      let scoreResults = null;
      let splitAuditInputs = null;
      let viewsAuditInputs = null;
      if (activeStage === 'scoring' && isSplitAuditScoring) {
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
        splitAuditInputs = [];
        for (const pd of readyPds) {
          sessionMgr?.updateInternalProgress?.(
            locale === 'en'
              ? `Preparing 3-column split audit board for ${pd.id}...`
              : `正在生成拆分件结构诊断板 (${pd.id})…`
          );
          const workSplitDir = path.join(projectDir, 'work', `split_audit_${pd.id}`);
          const prepared = await prepareSplitAuditForNode(active.path, pd.id, workSplitDir);
          splitAuditInputs.push(prepared);
          appendSessionLog(activeStage, {
            kind: 'system',
            text: `Prepared Split Audit [${pd.id} · ${pd.params?.partName || ''}] (threshold >= ${prepared.threshold}%)`,
          });
        }
      } else if (activeStage === 'scoring' && isViewsAuditScoring) {
        const vnNodes = lockInfo.targetNodeIds
          .map(tid => getNode(g, tid))
          .filter(n => n?.type === 'part_views' || n?.type === 'balance_views');
        const poolVns = vnNodes.length
          ? vnNodes
          : g.nodes.filter(n => (n.type === 'part_views' || n.type === 'balance_views') && getViewKeysForNode(n).every(k => n.data?.views?.[k]?.sha256));
        const readyVns = poolVns.filter(n => getViewKeysForNode(n).every(k => n.data?.views?.[k]?.sha256));
        if (!readyVns.length) {
          throw Error(
            locale === 'en'
              ? 'Target multi-view node has not generated all orthographic views yet. Complete Multi-Views (`views`) first.'
              : '目标多视图节点尚未完整生成全部正交视角，请先派发「做视图」生成完整视图后再做结构对齐打分。'
          );
        }
        viewsAuditInputs = [];
        for (const vn of readyVns) {
          sessionMgr?.updateInternalProgress?.(
            locale === 'en'
              ? `Computing 3D visual hull & multi-view alignment board for ${vn.id}...`
              : `正在计算多视图 3D 视觉壳投影与对齐诊断板 (${vn.id})…`
          );
          const workViewsDir = path.join(projectDir, 'work', `views_audit_${vn.id}`);
          const prepared = await prepareViewsAuditForNode(active.path, vn.id, workViewsDir);
          viewsAuditInputs.push(prepared);
          appendSessionLog(activeStage, {
            kind: 'system',
            text: `Prepared Views Audit [${vn.id} · ${vn.params?.partName || ''}]: Quant=${prepared.quantScore}% (threshold >= ${prepared.threshold}%)`,
          });
        }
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

        const isFollowupWithExistingScores = Boolean(
          dispatchedBy === 'direct' &&
          !effectiveForceNew &&
          String(userMessage || '').trim() &&
          scorerNodes.length > 0 &&
          scorerNodes.every(sc => sc.data?.currentScore != null)
        );

        if (isFollowupWithExistingScores) {
          scoreResults = scorerNodes.map(sc => ({
            scorerNodeId: sc.id,
            stage: sc.data?.evaluatedStage || resolveUpstreamMeshNode(g, sc.id)?.params?.stage || 'clay',
            score: sc.data?.currentScore,
            passed: scorerPassed(sc, g),
            metrics: sc.data?.metrics || null,
            defects: sc.data?.defects || [],
            surface_defects: sc.data?.surfaceDefects || [],
            board_path: '',
          }));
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
          for (const sc of readyScorers) {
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
            const resObj = await runScoreBlenderNode(active.path, sc.id, workScoreDir, active.path, {requireVisualAudit: !skipAgyAuditForLocalScore});
            scoreResults.push({
              scorerNodeId: sc.id,
              stage: resObj.stage,
              score: resObj.score,
              target_score: resObj.target_score,
              passed: resObj.passed,
              metrics: resObj.metrics,
              defects: resObj.defects || [],
              surface_defects: resObj.surface_defects || [],
              board_path: resObj.board_path || '',
              rendered_views: resObj.rendered_views || {},
            });
            appendSessionLog(activeStage, {
              kind: 'system',
              text: `Local Scorer [${sc.id} · ${resObj.stage}]: ${resObj.score}% (target >= ${resObj.target_score}%) -> ${resObj.passed ? 'PASS' : 'NEEDS FIX'}`,
            });
          }
          await sessionMgr?.syncActiveFromDiskIfChanged?.({broadcast: true});
        }

        assertRunCurrent(workerRun);
        const scoreSummary = await readGraphSummaryForPath(active.path);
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

      const latestProj = (await unpackProject(await fs.readFile(active.path))).project;
      const latestG = ensureNodeGraph(latestProj);
      const existingWorkFiles = await discoverExistingWorkFiles(projectDir, latestG, lockInfo.targetNodeIds);
      const prompt = buildStageSessionPrompt({
        stage: activeStage,
        subStage: isSplitAuditScoring ? 'split_audit' : isViewsAuditScoring ? 'views_audit' : selection.subStage,
        appRoot,
        project: latestProj,
        projectPath: active.path,
        projectDir,
        targetNodeIds: lockInfo.targetNodeIds,
        locale,
        userMessage,
        scoreResults,
        splitAuditInputs,
        viewsAuditInputs,
        exportedInputs,
        existingWorkFiles,
        freshSession: effectiveForceNew,
      });
      sess.lastPrompt = trimText(prompt);

      const sysCfg = await readSystemSettings();
      const agent = await activeAgent(findAgyCliExecutable,'worker',false);
      const legacy = resolveEffectiveAgyModelConfig(sysCfg, activeStage, {model, effort});
      const {model: effModel, effort: effEffort} = resolveTurnModel(agent, legacy);
      if (agent && sess.agentIdentity !== agent.identity) {
        sess.conversationId = '';
        sess.agentIdentity = agent.identity;
      }
      sess.lastCli = dispatchRec.cli = agent?.id || 'antigravity';
      sess.lastModel = effModel;
      sess.lastEffort = effEffort;
      dispatchRec.model = effModel;
      dispatchRec.effort = effEffort;
      const autoApprove = sysCfg.agyAutoApprove !== false;
      const timeoutSec = Number.isFinite(Number(sysCfg.agyTimeoutSec)) ? Number(sysCfg.agyTimeoutSec) : 0;

      await runSingleAgyTurn({
        stageId: activeStage,
        agent,
        projectDir,
        prompt,
        convId: sess.conversationId,
        locale,
        model: effModel,
        effort: effEffort,
        autoApprove,
        timeoutSec,
        dispatchId,
      });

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
      const isAbort = err?.code === 'AGY_ABORTED';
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
    void stopRunProcesses(workerRun);
    const cancelTask=masterRun?.cancelTask;
    void stopRunProcesses(masterRun);
    // Controlled CLI trees belong to the controller's job signals. Revoke
    // their leases before returning, leaving unclaimed jobs in the queue.
    if (cancelTask) {
      let reply=await cancelTask();
      if (reply.error?.code==='REVISION_CONFLICT') reply=await cancelTask();
      guard(reply.ok || reply.error?.code==='INVALID_STATE',reply.error?.code);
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

  // The read-only projection never dispatches, saves the graph, or selects a checkpoint.
  // Derive the directory from verified project inputs, never a path from the renderer.
  async function traceWorkspace(active) {
    const {dir,workspaceKey:key,inputVersion,projectId}=await agentWorkspace(active.path);
    if (projectKey(active)!==projectKey(sessionMgr.getState().active) || projectId!==active.id)
      throw conflict('Active project changed');
    return {dir,key,inputVersion,projectId};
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
      if (pathname === '/api/agy/trace-export' && req.method === 'POST') {
        const {projectId,key,delivery='download',...opts} = JSON.parse((await readBodyBuffer(req,65536)).toString('utf8'));
        const active = sessionMgr.getState().active;
        if (!active?.path || !projectId || projectId!==active.id) throw conflict('Active project mismatch');
        const {dir,key:liveKey,inputVersion} = await traceWorkspace(active);
        if (key!==liveKey) throw conflict('Stale workspace');
        if (!['disk','download'].includes(delivery)) throw Error('Invalid export delivery');
        const options = normalizeExportOptions(opts);
        const {project} = await unpackProject(await fs.readFile(active.path));
        const result = await exportAgentCheckpoints({...options,dir,inputVersion,projectId,projectDir:path.dirname(active.path),
          projectName:project.name,liveSettings:projectSettings(project.nodeGraph)});
        if (projectKey(active)!==projectKey(sessionMgr.getState().active)) throw conflict('Active project changed');
        if (delivery==='disk') {
          const {exportDir,batchName,count,formats,items} = result;
          sendJson(200,{ok:true,exportDir,batchName,count,formats,items});
        } else sendExportDownload(res,result);
        return true;
      }
      if (['/api/agy/trace','/api/agy/trace-image','/api/agy/trace-model'].includes(pathname) && req.method === 'GET') {
        const params = new URL(req.url,'http://localhost').searchParams;
        const active = sessionMgr.getState().active;
        if (!active?.path || params.get('projectId') !== active.id) throw conflict('Active project mismatch');
        const {dir,key,inputVersion} = await traceWorkspace(active);
        if (pathname !== '/api/agy/trace') {
          if (params.get('key') !== key) throw conflict('Stale workspace');
          const mesh = pathname.endsWith('-model');
          const read = mesh ? readAgentTraceModel : readAgentTraceImage;
          const bytes = await read(dir,params.get('id'),params.get('name')).catch(() => null);
          if (!bytes || projectKey(active) !== projectKey(sessionMgr.getState().active)) {
            sendJson(404,{error:'Trace asset unavailable'});
            return true;
          }
          res.writeHead(200,{'Content-Type':mesh ? 'application/zip' : 'image/png','Cache-Control':'no-store','X-Content-Type-Options':'nosniff'});
          res.end(bytes);
          return true;
        }
        const liveSettings = await unpackProject(await fs.readFile(active.path))
          .then(({project}) => projectSettings(project.nodeGraph))
          .catch(() => null);
        const {binding,state:s,clock,serverNow} = await masterHost.traceContext(active,inputVersion);
        const history = await readAgentTrace(dir,liveSettings,binding);
        // A completed part edit creates a TaskForked branch. Its allowed path
        // ends at the last editable part stage, before assembly and final.
        if (s?.state==='COMPLETED' && s.plan) for (const step of history.steps) {
          if (!step.partId || step.readOnly) continue;
          const route=s.plan.routes[step.partId];
          const i=route?.indexOf(step.stage)??-1;
          if (i<0 || s.bindings[step.partId+':'+step.stage]!==step.id || !s.heads[step.id]?.passed) {
            step.readOnly=true;
            continue;
          }
          step.partRefinementStages=route.slice(i).filter(stage=>!tripoStages.includes(stage));
        }
        if (projectKey(active) !== projectKey(sessionMgr.getState().active)) throw conflict('Active project changed');
        const live = masterRun?.blenderAgent && masterRun.key === projectKey(active) && (!masterRun.workspaceKey || masterRun.workspaceKey === key);
        const last = loadedProjectKey === projectKey(active) && masterSession.traceKey === key ? masterSession.traceStatus : null;
        // A chat can outlive a pause/stop. Conversely, a resumed operation can
        // have several workers without a foreground chat.
        const state=s?.state;
        const stopped=live && masterRun.aborted;
        const status=stopped ? 'aborted' : {COMPLETED:'completed',FAILED:'error',PAUSING:'pausing',
          PAUSED:s?.pauseMode==='cancel'?'aborted':'stalled',WAITING_USER:'waiting_user',RECOVERING:'recovering'}[state];
        const running=!status && Boolean(clock?.ticking || state==='RUNNING' || live);
        const run=live && running ? masterRun : null;
        sendJson(200,{...history,key,projectId:active.id,busy:running || isRunning() || state==='PAUSING' || state==='RECOVERING',running,
          serverNow:serverNow ?? Date.now(),startedAt:run?.startedAt || null,
          ...(clock && {activeMs:clock.activeMs,ticking:running && clock.ticking}),
          activeNodes:running && clock?.ticking!==false ? traceNodes(s,run) : [],
          status:running ? 'running' : status || (last === 'running' ? 'aborted' : last || 'idle'),
          round:run?.goalRound || 0,maxRounds:run?.maxGoalRounds || 0,activity:run?.activity || '',
          parallel:run?.parallel ? {...run.parallel,parts:run.parallel.parts.map(({
            partId,partName,runId,status,headId,seedId,startedAt,finishedAt,activeStage,activeRole,stageStartedAt,
          })=>({partId,partName,runId,status,headId,...(seedId ? {seedId} : {}),startedAt,finishedAt,activeStage,activeRole,stageStartedAt}))} : null,
          runId:running ? run?.traceRun || s?.taskId : '',baseId:run?.traceBase || ''});
        return true;
      }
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
        sendJson(200, {ok: true, hasActiveProject: true, projectPath: active.path, summary});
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

      if (pathname === '/api/agy/low-poly' && req.method === 'POST') {
        const request = JSON.parse((await readBodyBuffer(req,8192)).toString('utf8'));
        const result = await withRunSlot('master',{blenderAgent:true},async (_,active) => {
          if (!active.path || request.projectId !== active.id) throw conflict('Active project mismatch');
          const run = masterRun;
          const {dir,key,inputVersion} = await traceWorkspace(active);
          const ctx=await masterHost.bindings(active,inputVersion);
          const low = await deriveLowPoly({projectPath:active.path,dir,key,inputVersion,ctx,request,assertCurrent:()=>assertRunCurrent(run)});
          await sessionMgr.syncActiveFromDiskIfChanged({broadcast:true});
          return low;
        });
        sendJson(200,result);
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
            blenderAgent: req.headers['x-blender-agent'] === '1',
            goalMode: req.headers['x-goal-mode'] == null ? undefined : req.headers['x-goal-mode'] === '1',
            maxGoalRounds: Number(req.headers['x-goal-max-rounds']) || undefined,
            freshWorkers: String(req.headers['x-fresh-workers'] || '1') !== '0',
          };
        } else {
          const raw = await readBodyBuffer(req, 2 * 1024 * 1024);
          params = JSON.parse(raw.toString('utf8') || '{}');
          if (params.autoProduction!==undefined) guard(sameOrigin(req) && req.headers['sec-fetch-site']!=='cross-site','FORBIDDEN');
          if (params.refinement && (!params.blenderAgent || params.goalMode === false || params.refinement.projectId !== sessionMgr.getState().active?.id)) {
            throw conflict('Invalid Agent refinement request');
          }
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
    masterHost.close();
    const stopped = Promise.all([stopRunProcesses(workerRun), stopRunProcesses(masterRun)]);
    for (const client of [...sseClients]) {
      try { client.end(); } catch {}
    }
    sseClients.clear();
    return stopped;
  }

  return {
    handleAgyRequest,handleMasterRequest:masterHost.handle,externalMaster:masterHost.external,
    hasActiveTasks:()=>isRunning() || masterHost.hasActiveTasks(),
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
