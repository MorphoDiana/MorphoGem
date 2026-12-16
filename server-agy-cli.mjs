// MorphoGem In-App Antigravity CLI (agy) 5-Session Orchestrator & Headless Stream-JSON Runner
import fs from 'node:fs/promises';
import fsSync from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import {spawn, execFile} from 'node:child_process';
import {promisify} from 'node:util';
import {fileURLToPath} from 'node:url';
import {sameOrigin, atomicWrite, readSystemSettings} from './server-blender.mjs';
import {unpackProject} from './public/mgem-project.mjs';
import {
  AGY_MASTER_SESSION_META,
  AGY_STAGE_IDS,
  AGY_SESSION_STAGES,
  ensureNodeGraph,
  getNode,
  resolveUpstreamMeshNode,
  resolveDownstreamScorerNode,
  selectAgyStageExecution,
} from './public/node-graph.mjs';
import {
  computeLockedNodesForStage,
  buildStageSessionPrompt,
  buildGraphStatusSummary,
  buildMasterSessionPrompt,
} from './public/node-graph-prompts.mjs';
import {exportInputsForProject, runScoreBlenderNode} from './scripts/node-graph-cli.mjs';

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
  const cleaned = rawPath.trim().replace(/^"+|"+$/g, '');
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

export async function findAgyCliExecutable() {
  for (const envKey of ['MORPHOGEM_AGY_CLI', 'AGY_CLI', 'AGY_BIN']) {
    if (process.env[envKey]) {
      const valid = await validateAgyCliExecutable(process.env[envKey]);
      if (valid) return valid;
    }
  }
  const settings = await readSystemSettings();
  if (settings.agyCliPath) {
    const valid = await validateAgyCliExecutable(settings.agyCliPath);
    if (valid) return valid;
  }
  for (const loc of knownAgyInstallLocations()) {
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
  for (const envKey of ['MORPHOGEM_AGY_CLI', 'AGY_CLI', 'AGY_BIN']) {
    if (process.env[envKey]) await pushValid(process.env[envKey]);
  }
  const settings = await readSystemSettings();
  if (settings.agyCliPath) await pushValid(settings.agyCliPath);
  for (const loc of knownAgyInstallLocations()) {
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

function parseAgyModelsOutput(raw) {
  const out = [];
  const seen = new Set();
  for (const line of String(raw || '').split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || /^[-=]+$/.test(trimmed)) continue;
    const m = trimmed.match(/^([a-zA-Z0-9._:/-]+)\s*(.*)$/);
    if (!m) continue;
    const slug = m[1];
    if (seen.has(slug)) continue;
    seen.add(slug);
    const label = m[2] ? m[2].trim() : slug;
    out.push({slug, label});
  }
  return out;
}

export async function probeAgyCliStatus() {
  const settings = await readSystemSettings();
  const agyPath = await findAgyCliExecutable();
  const installCommand = process.platform === 'win32'
    ? 'irm https://antigravity.google/cli/install.ps1 | iex'
    : 'curl -fsSL https://antigravity.google/cli/install.sh | bash';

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

export function createAgySessionManager({sessionMgr, appRoot = defaultAppRoot, getServerOrigin = null} = {}) {
  const sseClients = new Set();
  let loadedProjectId = '';
  let loadedProjectDir = '';
  let masterSession = defaultEmptyStageSession('master');
  let sessions = createEmptySessionsMap();
  let dispatches = [];
  let masterRun = null; // { child, aborted }
  let workerRun = null; // { stage, dispatchId, child, aborted, loopMode }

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

  async function ensureProjectSessionsLoaded() {
    const active = sessionMgr?.getState?.()?.active || null;
    const curId = active?.id || '';
    const curDir = active?.directory || (active?.path ? path.dirname(active.path) : '');
    if (curId === loadedProjectId && curDir === loadedProjectDir) {
      return {active, sessionsFile: sessionsFileForDir(curDir)};
    }
    loadedProjectId = curId;
    loadedProjectDir = curDir;
    masterSession = defaultEmptyStageSession('master');
    sessions = createEmptySessionsMap();
    dispatches = [];
    const sf = sessionsFileForDir(curDir);
    if (sf && fsSync.existsSync(sf)) {
      try {
        const parsed = JSON.parse(await fs.readFile(sf, 'utf8'));
        const srcMap = parsed?.sessions || parsed || {};
        masterSession = normalizeLoadedSession('master', parsed?.master || srcMap.master);
        for (const id of AGY_STAGE_IDS) {
          sessions[id] = normalizeLoadedSession(id, srcMap[id]);
        }
        if (Array.isArray(parsed?.dispatches)) {
          dispatches = parsed.dispatches
            .slice(-MAX_DISPATCH_HISTORY)
            .map(d => (d?.status === 'running' ? {...d, status: 'aborted'} : d));
        }
      } catch {
        // start clean
      }
    }
    return {active, sessionsFile: sf};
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
      running: Boolean(masterRun || workerRun),
      masterRunning: Boolean(masterRun),
      workerRunning: Boolean(workerRun),
      loopRunning: Boolean(workerRun?.loopMode),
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

    const cliArgs = ['--input-format', 'stream-json', '--output-format', 'stream-json'];
    if (convId) cliArgs.push('--conversation', convId);
    if (autoApprove) cliArgs.push('--dangerously-skip-permissions');
    if (model) cliArgs.push('--model', model);
    if (effort) cliArgs.push('--effort', effort);
    if (timeoutSec > 0) cliArgs.push('--print-timeout', `${timeoutSec}s`);
    cliArgs.push('--add-dir', appRoot);
    if (path.resolve(projectDir) !== path.resolve(appRoot)) {
      cliArgs.push('--add-dir', projectDir);
    }

    const originUrl = typeof getServerOrigin === 'function' ? String(getServerOrigin() || '').trim() : '';
    const childEnv = {...process.env};
    if (originUrl) childEnv.MORPHOGEM_ORIGIN = originUrl;

    const spec = buildSpawnSpec(agyBin, cliArgs, {
      cwd: projectDir,
      stdio: ['pipe', 'pipe', 'pipe'],
      env: childEnv,
    });

    const isMaster = stageId === 'master';
    const child = spawn(spec.command, spec.args, spec.options);
    if (isMaster && masterRun) masterRun.child = child;
    if (!isMaster && workerRun) workerRun.child = child;

    const sess = getSessionObj(stageId);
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
        appendSessionLog(stageId, {kind: 'system', text: trimmed});
        broadcastEvent('text-delta', {stage: stageId, dispatchId, text: `${trimmed}\n`});
        return;
      }

      if (evt.event === 'init') {
        const cid = evt.conversation_id || evt.init?.conversation_id || '';
        if (cid) {
          sess.conversationId = cid;
          broadcastEvent('session-state', {stage: stageId, dispatchId, session: sess});
        }
        return;
      }

      if (evt.event === 'step_update' && evt.step_update) {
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
            toolName: tName,
            state: tState,
            durationSec: dur ?? null,
            text: summaryTxt,
          });
          if (!isMaster) {
            sessionMgr?.updateInternalProgress?.(`${tName} (${tState})...`);
          }
          broadcastEvent('tool-step', {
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

      if (evt.event === 'result' && evt.result) {
        finalResult = evt.result;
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

    child.stdout.on('data', chunk => {
      stdoutBuf += chunk.toString('utf8');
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
    child.stdin.write(payload, 'utf8');
    child.stdin.end();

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

    if ((isMaster ? masterRun?.aborted : workerRun?.aborted)) {
      const abortErr = Error(locale === 'en' ? 'Session stopped by user' : '会话已被用户手动停止');
      abortErr.code = 'AGY_ABORTED';
      throw abortErr;
    }

    if (finalResult && finalResult.status && finalResult.status !== 'SUCCESS') {
      throw Error(finalResult.error || `agy CLI exited with status ${finalResult.status}`);
    }
    if (exitCode !== 0 && !finalResult) {
      throw Error(stderrText.trim() || `agy CLI exited with code ${exitCode}`);
    }

    return {
      conversationId: sess.conversationId,
      response: sess.lastResponse,
      usage: sess.usage,
      result: finalResult,
    };
  }

  async function runMasterSession({
    intentStage = null,
    targetNodeIds = null,
    userMessage = '',
    forceNewSession = false,
    locale = 'zh-CN',
    model = '',
    effort = '',
  } = {}) {
    await ensureProjectSessionsLoaded();
    if (masterRun) {
      const err = Error(
        locale === 'en'
          ? 'Master Studio session is already running; wait for completion or stop it first.'
          : '主控会话正在执行调度中，请等待本轮完成或先点击停止。'
      );
      err.statusCode = 409;
      throw err;
    }

    const active = sessionMgr?.getState?.()?.active;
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

    masterRun = {child: null, aborted: false};
    broadcastEvent('session-state', {stage: 'master', session: masterSession});

    try {
      const inputsDir = path.join(loadedProjectDir || path.dirname(active.path), 'work', 'graph_inputs');
      await exportInputsForProject(active.path, inputsDir);

      const latestProj = (await unpackProject(await fs.readFile(active.path))).project;
      const prompt = buildMasterSessionPrompt({
        appRoot,
        project: latestProj,
        projectPath: active.path,
        projectDir: loadedProjectDir || path.dirname(active.path),
        serverOrigin: typeof getServerOrigin === 'function' ? getServerOrigin() : '',
        intentStage: validIntent,
        targetNodeIds: validTargets,
        userMessage: trimmedMsg,
        sessionsSnapshot: sessions,
        locale,
      });
      masterSession.lastPrompt = trimText(prompt);

      const sysCfg = await readSystemSettings();
      const effModel = model || sysCfg.agyModel || '';
      const effEffort = effort || sysCfg.agyEffort || '';
      const autoApprove = sysCfg.agyAutoApprove !== false;
      const timeoutSec = Number.isFinite(Number(sysCfg.agyTimeoutSec)) ? Number(sysCfg.agyTimeoutSec) : 0;

      await runSingleAgyTurn({
        stageId: 'master',
        projectDir: loadedProjectDir || path.dirname(active.path),
        prompt,
        convId: masterSession.conversationId,
        locale,
        model: effModel,
        effort: effEffort,
        autoApprove,
        timeoutSec,
      });

      masterSession.turnCount += 1;
      masterSession.status = 'completed';
      await sessionMgr?.syncActiveFromDiskIfChanged?.({broadcast: true});
      const graphSummary = await readGraphSummaryForPath(active.path);
      await persistSessions();
      broadcastEvent('run-complete', {
        stage: 'master',
        session: masterSession,
        dispatches,
        graphSummary,
      });
      return {
        ok: true,
        stage: 'master',
        session: masterSession,
        dispatches,
        graphSummary,
      };
    } catch (err) {
      const isAbort = err?.code === 'AGY_ABORTED';
      masterSession.status = isAbort ? 'aborted' : 'error';
      masterSession.lastError = String(err?.message || err);
      appendSessionLog('master', {kind: 'error', text: masterSession.lastError});
      if (!workerRun && sessionMgr?.getState?.()?.request?.status === 'running') {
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
    } finally {
      masterRun = null;
    }
  }

  async function runStageSession({
    stage = null,
    targetNodeIds = null,
    userMessage = '',
    forceNewSession = false,
    locale = 'zh-CN',
    model = '',
    effort = '',
    skipAgyAuditForLocalScore = false,
    dispatchedBy = 'direct',
  } = {}, {withinLoop = false} = {}) {
    await ensureProjectSessionsLoaded();
    if (!withinLoop && workerRun) {
      const err = Error(
        locale === 'en'
          ? `Another specialist worker (${workerRun.stage}) is already running.`
          : `专职子会话（${workerRun.stage}）正在执行，请等待完成或先点击停止。`
      );
      err.statusCode = 409;
      throw err;
    }

    const active = sessionMgr?.getState?.()?.active;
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

    if (forceNewSession) {
      sessions[activeStage] = defaultEmptyStageSession(activeStage);
    }
    const sess = sessions[activeStage];
    const dispatchId = `dsp_${crypto.randomUUID().slice(0, 8)}`;
    const dispatchRec = {
      id: dispatchId,
      stage: activeStage,
      subStage: selection.subStage || activeStage,
      taskBrief: String(userMessage || '').trim(),
      targetNodeIds: lockInfo.targetNodeIds,
      dispatchedBy: String(dispatchedBy || 'direct'),
      status: 'running',
      startedAt: new Date().toISOString(),
      finishedAt: null,
      conversationId: sess.conversationId || '',
      summary: '',
      scoreResults: null,
      error: '',
    };
    dispatches.push(dispatchRec);
    if (dispatches.length > MAX_DISPATCH_HISTORY) {
      dispatches = dispatches.slice(-MAX_DISPATCH_HISTORY);
    }
    syncMasterDispatchCard(dispatchRec);

    sess.status = 'running';
    sess.lastError = '';
    sess.targetNodeIds = lockInfo.targetNodeIds;
    sess.lastRunAt = dispatchRec.startedAt;
    appendSessionLog(activeStage, {
      kind: 'system',
      text: locale === 'en'
        ? `Dispatched [${activeStage}] worker (${lockInfo.targetNodeIds.length} target node(s))...`
        : `已派发「${AGY_SESSION_STAGES.find(s => s.id === activeStage)?.zh || activeStage}」子会话（目标 ${lockInfo.targetNodeIds.length} 个节点）…`,
    });

    if (!withinLoop) {
      workerRun = {stage: activeStage, dispatchId, child: null, aborted: false, loopMode: false};
    } else if (workerRun) {
      workerRun.stage = activeStage;
      workerRun.dispatchId = dispatchId;
    }

    await sessionMgr?.beginInternalStageRun?.({
      stage: activeStage,
      targetNodeIds: lockInfo.targetNodeIds,
      lockedNodeIds: lockInfo.lockedNodeIds,
      locale,
      progress: locale === 'en'
        ? `[${activeStage}] Worker exporting inputs & running agy CLI...`
        : `[${activeStage}] 子会话正在导出工程输入并连接 agy CLI…`,
    });
    broadcastEvent('dispatch-start', {stage: activeStage, dispatchId, dispatch: dispatchRec});
    broadcastEvent('session-state', {stage: activeStage, dispatchId, session: sess});

    try {
      const inputsDir = path.join(projectDir, 'work', 'graph_inputs');
      await exportInputsForProject(active.path, inputsDir);

      let scoreResults = null;
      if (activeStage === 'scoring') {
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
          String(userMessage || '').trim() &&
          scorerNodes.length > 0 &&
          scorerNodes.every(sc => sc.data?.currentScore != null)
        );

        if (isFollowupWithExistingScores) {
          scoreResults = scorerNodes.map(sc => ({
            scorerNodeId: sc.id,
            stage: sc.data?.evaluatedStage || 'clay',
            score: sc.data?.currentScore,
            target_score: sc.data?.targetUsed ?? 88,
            passed: Boolean(sc.data?.passed),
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
          for (const sc of readyScorers) {
            sessionMgr?.updateInternalProgress?.(
              locale === 'en'
                ? `Rendering & scoring ${sc.id} locally in Blender...`
                : `正在调用本机 Blender 渲染并定量打分 (${sc.id})…`
            );
            const workScoreDir = path.join(projectDir, 'work', `score_${sc.id}`);
            const resObj = await runScoreBlenderNode(active.path, sc.id, workScoreDir, active.path);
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

        if (skipAgyAuditForLocalScore) {
          sess.status = 'completed';
          sess.lastResponse = scoreResults
            .map(r => `[${r.scorerNodeId}] ${r.stage}: ${r.score}% (${r.passed ? 'PASS' : 'FAIL'})`)
            .join('\n');
          dispatchRec.status = 'completed';
          dispatchRec.finishedAt = new Date().toISOString();
          dispatchRec.summary = sess.lastResponse;
          dispatchRec.scoreResults = scoreResults;
          syncMasterDispatchCard(dispatchRec);
          await persistSessions();
          await sessionMgr?.finishInternalStageRun?.({ok: true});
          const graphSummary = await readGraphSummaryForPath(active.path);
          broadcastEvent('dispatch-complete', {stage: activeStage, dispatchId, dispatch: dispatchRec});
          broadcastEvent('run-complete', {stage: activeStage, dispatchId, session: sess, scoreResults, graphSummary});
          return {ok: true, dispatchId, stage: activeStage, session: sess, summary: sess.lastResponse, scoreResults, graphSummary};
        }
      }

      const latestProj = (await unpackProject(await fs.readFile(active.path))).project;
      const prompt = buildStageSessionPrompt({
        stage: activeStage,
        subStage: selection.subStage,
        appRoot,
        project: latestProj,
        projectPath: active.path,
        projectDir,
        targetNodeIds: lockInfo.targetNodeIds,
        locale,
        userMessage,
        scoreResults,
      });
      sess.lastPrompt = trimText(prompt);

      const sysCfg = await readSystemSettings();
      const effModel = model || sysCfg.agyModel || '';
      const effEffort = effort || sysCfg.agyEffort || '';
      const autoApprove = sysCfg.agyAutoApprove !== false;
      const timeoutSec = Number.isFinite(Number(sysCfg.agyTimeoutSec)) ? Number(sysCfg.agyTimeoutSec) : 0;

      await runSingleAgyTurn({
        stageId: activeStage,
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

      dispatchRec.status = 'completed';
      dispatchRec.finishedAt = new Date().toISOString();
      dispatchRec.conversationId = sess.conversationId || '';
      dispatchRec.summary = trimText(sess.lastResponse || '', 2400);
      dispatchRec.scoreResults = scoreResults;
      syncMasterDispatchCard(dispatchRec);

      await persistSessions();
      await sessionMgr?.finishInternalStageRun?.({ok: true});
      const graphSummary = await readGraphSummaryForPath(active.path);
      broadcastEvent('dispatch-complete', {stage: activeStage, dispatchId, dispatch: dispatchRec});
      broadcastEvent('run-complete', {stage: activeStage, dispatchId, session: sess, scoreResults, graphSummary});
      return {
        ok: true,
        dispatchId,
        stage: activeStage,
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
      dispatchRec.conversationId = sess.conversationId || '';
      dispatchRec.error = sess.lastError;
      syncMasterDispatchCard(dispatchRec);

      await persistSessions().catch(() => {});
      await sessionMgr?.finishInternalStageRun?.({ok: false, error: sess.lastError});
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
    } finally {
      if (!withinLoop) {
        workerRun = null;
      }
    }
  }

  async function runClosedLoop({targetNodeId = '', locale = 'zh-CN', maxIterations = null, userMessage = '', dispatchedBy = 'direct'} = {}) {
    await ensureProjectSessionsLoaded();
    if (workerRun) {
      const err = Error(`Another specialist worker (${workerRun.stage}) is already running.`);
      err.statusCode = 409;
      throw err;
    }
    const active = sessionMgr?.getState?.()?.active;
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

    workerRun = {stage: 'clay', dispatchId: '', child: null, aborted: false, loopMode: true};
    let lastPassed = false;
    let lastScore = null;
    let lastStage = modelNode0.params?.stage || 'clay';
    let ran = 0;

    try {
      for (let iter = 1; iter <= maxIter; iter++) {
        if (workerRun.aborted) break;
        const curProj = (await unpackProject(await fs.readFile(active.path))).project;
        const curG = ensureNodeGraph(curProj);
        const curModel = getNode(curG, modelNode0.id);
        const curStage = curModel?.params?.stage || 'clay';
        lastStage = curStage;

        if (curStage === 'clay_assembly') {
          ran++;
          broadcastEvent('loop-step', {iteration: iter, maxIterations: maxIter, step: 'clay_assembly', stage: 'clay'});
          await runStageSession({stage: 'clay', targetNodeIds: [curModel.id], userMessage, locale, dispatchedBy}, {withinLoop: true});
          break;
        }

        const workStage = (curStage === 'coloring' || curStage === 'material') ? 'uv_coloring' : 'clay';
        ran++;
        broadcastEvent('loop-step', {iteration: iter, maxIterations: maxIter, step: 'model', stage: workStage});
        await runStageSession({stage: workStage, targetNodeIds: [curModel.id], userMessage, locale, dispatchedBy}, {withinLoop: true});
        if (workerRun.aborted) break;

        if (scorerNode0) {
          broadcastEvent('loop-step', {iteration: iter, maxIterations: maxIter, step: 'scoring', stage: 'scoring'});
          const scoreOut = await runStageSession({stage: 'scoring', targetNodeIds: [scorerNode0.id], locale, dispatchedBy}, {withinLoop: true});
          const latestProj = (await unpackProject(await fs.readFile(active.path))).project;
          const latestSc = getNode(ensureNodeGraph(latestProj), scorerNode0.id);
          lastPassed = Boolean(latestSc?.data?.passed);
          lastScore = latestSc?.data?.currentScore ?? scoreOut?.scoreResults?.[0]?.score ?? null;
          if (lastPassed) break;
        } else {
          break;
        }
      }
      const graphSummary = await readGraphSummaryForPath(active.path);
      return {ok: true, iterations: ran, passed: lastPassed, stage: lastStage, score: lastScore, graphSummary};
    } finally {
      workerRun = null;
    }
  }

  async function stopActiveRun() {
    if (!workerRun && !masterRun) return {ok: true, stopped: false};
    const stoppedWorker = workerRun?.stage || null;
    const stoppedMaster = Boolean(masterRun);
    if (workerRun) {
      workerRun.aborted = true;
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
    await persistSessions().catch(() => {});
    await sessionMgr?.finishInternalStageRun?.({ok: false, error: 'Stopped by user'});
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
        sendJson(200, {ok: true, hasActiveProject: true, projectPath: active.path, summary});
        return true;
      }

      if (pathname === '/api/agy/login' && req.method === 'POST') {
        const agyBin = await findAgyCliExecutable();
        if (!agyBin) {
          sendJson(400, {error: '未找到 agy CLI 可执行文件，请先安装或配置路径。', code: 'AGY_NOT_FOUND'});
          return true;
        }
        const statusRes = await runShortAgyCmd(agyBin, ['login', '--status'], 4000);
        if (statusRes.code === 0) {
          sendJson(200, {ok: true, alreadyAuthenticated: true, status: await probeAgyCliStatus()});
          return true;
        }
        const spec = buildSpawnSpec(agyBin, ['login'], {detached: true, stdio: 'ignore'});
        const child = spawn(spec.command, spec.args, spec.options);
        child.unref();
        sendJson(200, {
          ok: true,
          launched: true,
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
        const out = await runStageSession({
          ...body,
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
        await ensureProjectSessionsLoaded();
        const raw = await readBodyBuffer(req, 65536);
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
      if (runObj?.child && !runObj.child.killed) {
        try { runObj.child.kill('SIGTERM'); } catch {}
      }
    }
    workerRun = null;
    masterRun = null;
    for (const client of [...sseClients]) {
      try { client.end(); } catch {}
    }
    sseClients.clear();
  }

  return {
    handleAgyRequest,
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
