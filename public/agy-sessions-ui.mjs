// MorphoGem Unified Single-Session AI Assistant Console UI
// Host control plane: SSE gap recovery, telemetry, milestones and trusted decisions.
import {tr, getLocale, onLocaleChange} from './i18n.mjs';
import {imageAttemptMicros} from './production-budget.mjs';

export function initAgySessionsUI(hooks = {}) {
  const host = document.querySelector('#nodeGraphWorkspace') || document.body;

  const drawer = document.createElement('aside');
  drawer.id = 'agySessionsDrawer';
  drawer.className = 'agy-sessions-drawer';
  drawer.hidden = true;
  drawer.setAttribute('aria-label', 'MorphoGem Unified AI Console');
  drawer.innerHTML = `
    <div class="agy-drawer-head">
      <div class="agy-drawer-title-row">
        <strong id="agyDrawerTitle">🧠 MorphoGem AI 助手</strong>
        <button type="button" id="agyDrawerStatusPill" class="sys-tag warn" title="点击配置 CLI、模型与生图通道">检测中…</button>
        <button type="button" id="agentCliSettings" class="ng-btn cyan" style="padding:2px 7px;font-size:10.5px">CLI · API Keys</button>
      </div>
      <button type="button" id="agyDrawerCloseBtn" class="agy-icon-btn" title="收起控制台">×</button>
    </div>

    <div id="agyMasterTelemetryBar" class="agy-telemetry-bar" hidden></div>
    <div id="agyMasterInputsBar" class="agy-inputs-bar" hidden></div>

    <div id="agyModelBar" class="agy-model-bar" hidden>
      <div id="agyMasterModelControls" class="agy-model-row">
        <label class="agy-model-chip" style="flex:1" title="设置主控模型，留空则跟随全局默认">
          <span id="agyQuickMasterLbl">🧠 模型</span>
          <select id="agyQuickMasterModelSelect" class="agy-model-select" style="flex:1"></select>
        </label>
      </div>
    </div>

    <div id="agyRunningBanner" class="agy-goal-banner" hidden></div>

    <div class="agy-meta-bar">
      <div class="agy-meta-badges">
        <span id="agyConvBadge" class="agy-conv-badge" title="">新会话</span>
        <span id="agyTurnsBadge" class="agy-stat-badge" hidden></span>
        <span id="agyTokensBadge" class="agy-stat-badge" hidden></span>
      </div>
      <div class="agy-meta-actions">
        <button type="button" id="agyAutomaticBtn" class="ng-btn primary"></button>
        <button type="button" id="agyDrawerStopBtn" class="ng-btn danger" hidden>⏹ 停止</button>
        <button type="button" id="agyDrawerResetBtn" class="ng-btn" title="重置当前会话上下文">🔄 重置</button>
        <button type="button" id="agyDrawerPromptToggleBtn" class="ng-btn" title="查看最近一次发送的完整指令">📄 提示词</button>
      </div>
    </div>

    <pre id="agyDrawerPromptPre" class="agy-prompt-pre" hidden></pre>

    <div id="agyMilestoneHost" class="agy-milestone-host" hidden></div>
    <div id="agySkillProposalHost" class="agy-skill-proposal-host" hidden></div>

    <div id="agyLogViewport" class="agy-log-view"></div>

    <form id="agyFollowupForm" class="agy-followup-bar">
      <input
        type="text"
        id="agyFollowupInput"
        class="ng-input"
        autocomplete="off"
        placeholder="${tr('描述建模需求，主控会按工程配置执行…', 'Describe what to build using the project settings…')}"
      >
      <button type="submit" id="agyFollowupSendBtn" class="ng-btn emerald">发送</button>
    </form>
  `;
  host.append(drawer);

  const telemetryBar = drawer.querySelector('#agyMasterTelemetryBar');
  const inputsBar = drawer.querySelector('#agyMasterInputsBar');
  const milestoneHost = drawer.querySelector('#agyMilestoneHost');
  const skillProposalHost = drawer.querySelector('#agySkillProposalHost');
  const modelBar = drawer.querySelector('#agyModelBar');
  const quickMasterLbl = drawer.querySelector('#agyQuickMasterLbl');
  const quickMasterModelSelect = drawer.querySelector('#agyQuickMasterModelSelect');
  const runningBanner = drawer.querySelector('#agyRunningBanner');
  const statusPill = drawer.querySelector('#agyDrawerStatusPill');
  const convBadge = drawer.querySelector('#agyConvBadge');
  const turnsBadge = drawer.querySelector('#agyTurnsBadge');
  const tokensBadge = drawer.querySelector('#agyTokensBadge');
  const stopBtn = drawer.querySelector('#agyDrawerStopBtn');
  const resetBtn = drawer.querySelector('#agyDrawerResetBtn');
  const promptToggleBtn = drawer.querySelector('#agyDrawerPromptToggleBtn');
  const promptPre = drawer.querySelector('#agyDrawerPromptPre');
  const logView = drawer.querySelector('#agyLogViewport');
  const followupForm = drawer.querySelector('#agyFollowupForm');
  const followupInput = drawer.querySelector('#agyFollowupInput');
  const followupSendBtn = drawer.querySelector('#agyFollowupSendBtn');

  let agyStatus = {installed: null, authenticated: false, agyPath: '', version: '', model: ''};
  let probeRevision = 0;
  let probeFailed = false;
  let checking = false;
  let cliProbing = false;
  const expandedTools = new Set();

  function isCliProbePrompt(text) {
    return /RUNTIME_INCOMPATIBLE|私有 MCP 握手|private CLI MCP handshake|CLI role disabled|CLI 角色已禁用|Unverified CLI role/i.test(String(text || ''));
  }

  function currentUnverifiedResumeTarget(s = sessionsState.master) {
    if (sessionsState.running || sessionsState.masterRunning || sessionsState.workerRunning) return null;
    const pausedOnProbe = s?.goalStatus === 'runtime_incompatible' || s?.traceStatus === 'runtime_incompatible';
    if (!pausedOnProbe) return null;
    const planeTaskId = masterPlane.taskId || '';
    if (!/^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/i.test(planeTaskId)) return null;
    if (s?.taskId && s.taskId !== planeTaskId) return null;
    if (!masterPlane.data || ['COMPLETED', 'FAILED', 'RUNNING', 'PAUSING'].includes(masterPlane.data.state)) return null;
    if (!masterPlane.projectId || !sessionsState.projectId || masterPlane.projectId !== sessionsState.projectId) return null;
    if (!Number.isInteger(masterPlane.revision)) return null;
    const logs = Array.isArray(s?.logs) ? s.logs : [];
    if (!logs.some(e => e?.kind === 'user' && String(e.text || '').trim())) return null;
    const lastLog = logs.at(-1);
    const hasTrailingProbeError = lastLog?.kind === 'error' && isCliProbePrompt(lastLog.text);
    const isLegacyZeroTurnPause = lastLog?.kind === 'user' && s?.turnCount === 0 && masterPlane.revision === 0;
    if (!hasTrailingProbeError && !isLegacyZeroTurnPause) return null;
    return {
      projectId: masterPlane.projectId,
      taskId: planeTaskId,
      revision: masterPlane.revision,
      logLength: logs.length,
    };
  }

  async function runInlineCliProbe({resumeAfter = false} = {}) {
    if (cliProbing) return;
    const captured = resumeAfter ? currentUnverifiedResumeTarget() : null;
    cliProbing = true;
    renderActiveSession();
    hooks.toast?.(tr('⏳ 正在实测本机 CLI 四角色私有 MCP 隔离与合成图挑战（约 30~90 秒）…', '⏳ Probing local CLI 4-role private MCP sandbox & synthetic vision challenge (30–90s)…'));
    try {
      const res = await fetch('/api/ai-config', {
        method: 'POST',
        headers: {'Content-Type': 'application/json'},
        body: JSON.stringify({action: 'vision-probe', track: 'cli', probeRoutes: true}),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok || data?.ok === false || data?.error) {
        throw new Error(data?.error || data?.detail || data?.reason || `HTTP ${res.status}`);
      }
      if (typeof CustomEvent === 'function') {
        window.dispatchEvent?.(new CustomEvent('morphogem-ai-config-changed'));
      }
      await refreshAgentCli();
      const [, sessionsFresh] = await refreshSessions({withMasterStatus: false, returnStatus: true});
      const masterFresh = await refreshMasterStatus({resetCursor: false});
      if (data.vision && data.tools && data.dialogue) {
        hooks.toast?.(tr('✓ 本机 CLI 四角色私有 MCP 握手与看图体检全部通过！', '✓ Local CLI 4-role MCP & vision probe passed!'));
        const nowTarget = captured && sessionsFresh && masterFresh ? currentUnverifiedResumeTarget() : null;
        const stillBound = Boolean(
          captured &&
          nowTarget &&
          nowTarget.projectId === captured.projectId &&
          nowTarget.taskId === captured.taskId &&
          nowTarget.revision === captured.revision &&
          nowTarget.logLength === captured.logLength
        );
        cliProbing = false;
        renderActiveSession();
        if (stillBound && hooks.runAgyMaster) {
          await hooks.runAgyMaster({
            blenderAgent: true,
            resumeTaskId: captured.taskId,
            expectedProjectId: captured.projectId,
          });
          await refreshMasterStatus({resetCursor: false});
        }
        return;
      }
      const detail = data.detail || data.reason || 'RUNTIME_INCOMPATIBLE';
      hooks.toast?.(tr(`⚠ CLI 体检未全部通过：${detail}`, `⚠ CLI probe incomplete: ${detail}`));
    } catch (err) {
      hooks.toast?.(err?.message || String(err));
    } finally {
      cliProbing = false;
      renderActiveSession();
    }
  }
  const emptySess = () => ({stage: 'master', conversationId: '', status: 'idle', turnCount: 0, logs: []});
  let sessionsState = {
    projectId: null,
    masterRunning: false,
    workerRunning: false,
    running: false,
    round: 0,
    maxRounds: 0,
    master: emptySess(),
  };
  let eventSrc = null;
  let showPromptPreview = false;

  // --- Host Control Plane State (taskId + seq cursor, milestone decision, userGate & telemetry) ---
  let masterPlane = {
    projectId: null,
    taskId: null,
    revision: 0,
    seq: 0,
    lastCursorSeq: 0,
    eventBuffer: [],
    data: null,
    runtimeSummary: null,
    milestone: null,
    decisionPending: false,
    draftBomOverrides: new Map(),
    refreshedBlobs: new Set(),
    archivedCards: [],
    skillProposals: [],
    dismissedProposals: new Set(),
  };
  let masterFetchSeq = 0;
  let progressRefresh = null;
  let resumeTokenDraft = null;

  function makeEl(tag, className = '', text = null) {
    const node = document.createElement(tag);
    if (className) node.className = className;
    if (text != null) node.textContent = String(text);
    if (tag === 'button') node.type = 'button';
    return node;
  }

  function formatUsdMicros(micros) {
    if (!Number.isFinite(micros) || micros < 0) return tr('按实计费', 'Metered');
    const usd = micros / 1_000_000;
    return `$${usd >= 1 ? usd.toFixed(2) : usd.toFixed(4)}`;
  }

  function imageBudgetLabel(pool) {
    if (pool.limitMicros===0) return tr('生图 API 未授权 · 仅用 CLI','Image API off · CLI only');
    const money=micros=>'$'+(micros/1e6).toFixed(2);
    const reserved=pool.reservedMicros>0 ? tr(`（预留 ${money(pool.reservedMicros)}）`,` (${money(pool.reservedMicros)} reserved)`) : '';
    const limit=`${money(pool.usedMicros)}${reserved} / ${money(pool.limitMicros)}`;
    const count=Math.floor(pool.availableMicros/imageAttemptMicros);
    const available=count>0 ? tr(` · 还可预留 ${count} 次`,` · ${count} more ${count===1?'call':'calls'} available`) : '';
    return tr('生图 API '+limit,'Image API '+limit)+available;
  }

  function stageLabel(stage) {
    const labels = {
      bom: tr('拆件清单', 'BOM'),
      whole_views: tr('整机多视图', 'Whole Views'),
      part_design: tr('单件设计', 'Part Design'),
      part_views: tr('单件正交图', 'Part Views'),
      clay: tr('Blender 白模', 'Clay'),
      coloring: tr('多视上色', 'Coloring'),
      material: tr('PBR 材质', 'Material'),
      tripo_mesh: tr('Tripo 柔体建模', 'Tripo Mesh'),
      tripo_retexture: tr('Tripo 贴图精修', 'Tripo Retexture'),
      assembly: tr('整模合体', 'Assembly'),
      final: tr('最终交付', 'Final'),
      lowpoly: tr('低模拓扑', 'Low-Poly'),
    };
    return Object.hasOwn(labels, stage) ? labels[stage] : '';
  }

  const localizeStage = stage => stageLabel(stage) || stage || '';

  function localizeMasterState(st) {
    return ({
      IDLE: tr('待命', 'Idle'),
      READY: tr('计划就绪', 'Ready'),
      RUNNING: tr('生产中', 'Running'),
      DECISION: tr('待裁决', 'Decision'),
      WAITING_USER: tr('待美术确认', 'Waiting Confirmation'),
      PAUSING: tr('收敛暂停中', 'Pausing'),
      PAUSED: tr('已暂停', 'Paused'),
      RECOVERING: tr('恢复对账中', 'Recovering'),
      COMPLETED: tr('已交付完成', 'Completed'),
      FAILED: tr('冻结待查', 'Frozen'),
    })[st] || st || '';
  }

  function hasBudgetBlock(data) {
    return data?.pendingReasons?.includes('BUDGET_EXHAUSTED') || data?.decision?.reasons?.includes('BUDGET_EXHAUSTED') ||
      data?.blockedStages?.some(row => row.code === 'BUDGET_EXHAUSTED');
  }

  const continuousBuild = data => data?.budget?.continuous === true;
  const continuousLabel = () => tr('不限制作次数和运行时间 · 同一视图同一问题在该视图通过前累计出现 3 次时暂停', 'No limit on production attempts or runtime · Pause on the third report of the same issue in the same view before it passes');
  const viewRoundsSpent = b => b?.viewRoundsExhausted === true && b.kind === 'produce' &&
    ['whole_views','part_views'].includes(b.stage);
  const partLabel = id => typeof id === 'string' && /^[A-Za-z0-9][A-Za-z0-9_-]{0,79}$/.test(id) ? id : '';

  // A legacy task can still carry the original budget error after the host
  // corrected a pre-dispatch approval. Use the current ledger counts.
  function currentStageBudget(data) {
    const b = data?.stageBudget;
    if (!b || (continuousBuild(data) && !viewRoundsSpent(b)) || !['PAUSED', 'DECISION'].includes(data.state) || !hasBudgetBlock(data) ||
        (data.budgetIssue && data.budgetIssue !== 'stage') || !stageLabel(b.stage) ||
        !['produce', 'audit_only', 'mirror'].includes(b.kind) ||
        !Number.isSafeInteger(b.used) || b.used < 0 || !Number.isSafeInteger(b.limit) || b.limit < 1) return null;
    return b;
  }

  function visibleBudgetReasons(data, reasons) {
    const obsolete = continuousBuild(data) && (data.budgetIssue === 'stage' || (!data.budgetIssue && data.stageBudget));
    return obsolete || currentStageBudget(data) || resumeGate(data)?.legacyViewLimit === true
      ? reasons.filter(code => code !== 'BUDGET_EXHAUSTED') : reasons;
  }

  const label = (map, code) => typeof code === 'string' && Object.hasOwn(map, code) ? map[code] : '';
  function viewLabel(code) {
    return label({
      front: tr('正视图', 'Front view'), left: tr('左视图', 'Left view'), right: tr('右视图', 'Right view'),
      top: tr('俯视图', 'Top view'), back: tr('后视图', 'Back view'), bottom: tr('仰视图', 'Bottom view'),
    }, code);
  }

  function viewIssueLabel(code) {
    return label({
      identity: tr('部件特征不符', 'Part identity mismatch'), scale: tr('比例不符', 'Scale mismatch'),
      orientation: tr('视角或朝向不符', 'Incorrect camera or orientation'), silhouette: tr('轮廓不符', 'Silhouette mismatch'),
      color: tr('配色不符', 'Color mismatch'), occlusion: tr('遮挡关系不符', 'Incorrect occlusion'),
      alignment: tr('视图未对齐', 'Misaligned views'), missing_views: tr('缺少视图', 'Missing views'),
      handedness: tr('左右颠倒', 'Left and right reversed'),
    }, code);
  }

  function currentDraftStall(data) {
    const stall = data?.productionProgress?.draftStall;
    if (data?.state !== 'PAUSED' || !stall || !data.pendingReasons?.includes('NO_PROGRESS') ||
        !data.pendingReasons.includes('QUALITY_FAILED') || data.pendingReasons.includes('BUDGET_EXHAUSTED') ||
        !Number.isSafeInteger(stall.attempts) || stall.attempts < 2 || !viewLabel(stall.view)) return null;
    return stall;
  }

  function stageBudgetNotice(data, b) {
    const kind = b.kind === 'audit_only' ? tr('审核', 'Review') :
      b.kind === 'mirror' ? tr('镜像制作', 'Mirror production') : tr('制作', 'Production');
    const part = partLabel(b.partId);
    const view = viewLabel(b.view), area = viewIssueLabel(b.area);
    const error = label({
      QUALITY_FAILED: tr('上次未通过质量检查', 'Last quality check failed'),
      NO_PROGRESS: tr('上次未取得进展', 'No progress on the last attempt'),
      AUDIT_INVALID: tr('上次审核结果无效', 'Invalid review result'),
      AUDIT_MISSING: tr('上次缺少审核结果', 'Missing review result'),
      PROVIDER_UNAVAILABLE: tr('上次服务不可用', 'Service unavailable on the last attempt'),
      TIMEOUT: tr('上次请求超时', 'Last request timed out'),
      APPROVAL_REQUIRED: tr('上次请求需要授权', 'Approval was required'),
    }, b.lastError);
    if (viewRoundsSpent(b)) {
      return [localizeStage(b.stage), part, error, view, area, tr(
        '已达视图制作上限（3 轮）。恢复任务或开启连续制作不会增加轮数。请核对参考图和审核意见后再修订。',
        'The 3-round view limit has been reached. Resuming or enabling continuous production cannot add rounds. Check the references and review notes before revising.'
      )].filter(Boolean).join(' · ');
    }
    const remaining = b.limit - b.used;
    let next = tr('次数已用完。可通过「全自动建模」新建任务。', 'No attempts left. Use Automatic build to start a new task.');
    if (remaining > 0) {
      next = tr(`还可尝试 ${remaining} 次。`, `${remaining} ${remaining === 1 ? 'attempt' : 'attempts'} left.`);
      if (resumeGate(data)) next += tr('可恢复当前任务。', ' Resume this task to continue.');
      else if (data.state === 'DECISION' && !data.userGate && (!data.decision?.allowed || data.decision.allowed.includes('advance')))
        next += tr('发送“继续”即可重试。', ' Send “continue” to retry.');
    }
    return [localizeStage(b.stage), part, `${kind} ${b.used}/${b.limit}`, error, view, area, next].filter(Boolean).join(' · ');
  }

  function budgetNotice(data) {
    if (resumeGate(data)?.legacyViewLimit === true) return tr(
      '旧版视图次数上限已取消。点击「一键恢复」保留当前工程和已有视图，继续返修并复审。原任务的作业、时间和费用设置保持不变。',
      'The old view attempt limit has been removed. Choose One-click resume to keep this project and its views, then continue repairs and review. Job, time and spending settings stay in place.');
    const detail = currentStageBudget(data);
    if (detail) return stageBudgetNotice(data, detail);
    const issue = data?.budgetIssue;
    if (issue === 'image') return tr(
      '生图 API 可用额度不足 0.50 美元，且没有可用的 CLI 生图渠道。请检查生图顺序和全局费用上限，或在新任务中单独授权生图预算。',
      'Less than $0.50 is available for image requests and no image CLI is available. Check the image order and global spending cap, or authorize a separate image budget in a new task.');
    if (continuousBuild(data) && issue !== 'job') {
      if (issue === 'stage' || (!issue && data.stageBudget) || !hasBudgetBlock(data)) return continuousLabel();
      return tr('请检查费用上限、Tripo 调用次数和本次作业的单步预留。', 'Check the spending limit, Tripo call limit and this job’s reservation.');
    }
    if (issue === 'stage') return tr(
      '本阶段的制作或审核次数已用完。恢复任务不会重置次数。如需重试，请新建任务。',
      'This stage has used all production or review attempts. Resuming keeps the same limit. Start a new task to retry.');
    const over = data?.blockedStages?.find(row => Number.isSafeInteger(row.tokenOverrun) && row.tokenOverrun > 0);
    if (issue === 'job' && over && data.state === 'PAUSED' && data.resumeGate && data.budget?.tokenBudgetCheck !== false) return tr(
      `CLI 制作任务超出单次预留 ${over.tokenOverrun} 个 Token。可在恢复前取消勾选下方的预算检测，后续制作任务将照常记录用量。`,
      `A CLI production job exceeded its reservation by ${over.tokenOverrun} tokens. You can turn off the check below before resuming. Usage will still be recorded.`);
    if (issue === 'job') return tr(
      '当前作业的单步预留不足。任务总额可能仍有剩余，请检查该阶段的请求量和重试次数。',
      'This step exceeded its job reservation. The task may still have budget left. Check requests and retries for this stage.');
    const repair = data?.repairJobs;
    if (issue === 'task' && Number.isSafeInteger(repair?.required) && Number.isSafeInteger(repair.remaining) &&
        repair.remaining >= 0 && repair.required > repair.remaining) return tr(
      `本轮返修和独立复审至少需要 ${repair.required} 个作业，当前任务还剩 ${repair.remaining} 个。未启动这批返修。如需提高上限，请按新预算开工。`,
      `This repair and its independent reviews require at least ${repair.required} jobs. You have ${repair.remaining} left. This batch did not start. Start a new task to raise the limit.`);
    if (issue === 'task') return tr(
      '任务剩余额度不足。请核对已用和已预留的额度。需要提高任务上限时，请按新预算开工。',
      'The remaining task budget is insufficient. Check usage and reservations. Start a new task to raise the limits.');
    return tr(
      '可用额度不足。请检查任务总限额和当前作业的单步预留，任一不足都可能中断执行。',
      'Check the task budget and this step’s reservation. Either limit can block execution.');
  }

  function reviewingFailure(data) {
    return data?.state === 'DECISION' && !data.userGate && data.productionProgress?.reviewingFailure === true;
  }

  function heldPartLabels(data) {
    const labels = new Set();
    if (!Array.isArray(data?.blockedStages)) return [];
    for (const row of data.blockedStages) {
      const id = partLabel(row?.partId);
      if (!id || !['part_design','clay','coloring','material'].includes(row.stage)) continue;
      labels.add(id + ' · ' + localizeStage(row.stage));
    }
    return [...labels];
  }

  function automaticBanner(data) {
    // A pause event can arrive before the last snapshot's jobs have drained.
    const progress = data.state === 'RUNNING' ? data.productionProgress : null;
    const labels = [...new Set((progress?.stages || []).filter(row => row.stage).map(row =>
      [partLabel(row.partId), localizeStage(row.stage) + (row.kind === 'audit_only' ? tr('审核', ' review') : '')]
        .filter(Boolean).join(' · ')))];
    const parts = [data.confirmEachStage ? tr('分阶段建模','Staged build') : tr('全自动建模', 'Automatic build')];
    if (reviewingFailure(data)) {
      const failed = [...new Set((data.blockedStages || []).map(row=>row.stage).filter(Boolean))];
      parts.push(tr('主控正在分析退回原因', 'Master is reviewing the failed step'));
      if (failed.length) parts.push(failed.slice(0, 2).map(stage=>localizeStage(stage)).join(' / '));
    } else if (labels.length) parts.push(labels.join(' / '));
    else if (data.state === 'RUNNING' && progress?.queuedJobs > 0) parts.push(tr('已接收作业，等待调度', 'Jobs accepted, waiting for dispatch'));
    else parts.push(data.state === 'PAUSING' ? localizeMasterState(data.state) : tr('正在制作和审核…', 'Producing and reviewing…'));
    const lanes = progress?.stages?.length;
    const checks = (progress?.stages || []).reduce((total,row) =>
      total + (row.kind === 'audit_only' && Number.isSafeInteger(row.viewChecks) && row.viewChecks > 0 ? row.viewChecks : 0), 0);
    if (checks) parts.push(tr('正在复核 ' + checks + ' 项视图疑点', 'Checking ' + checks + ' deferred view ' + (checks === 1 ? 'issue' : 'issues')));
    if (data.state === 'RUNNING' && Array.isArray(data.blockedStages)) {
      const held = [...new Set(data.blockedStages.filter(row => row?.stage === 'part_views')
        .map(row => partLabel(row.partId)).filter(Boolean))];
      if (held.length) parts.push(tr('待处理的部件视图 ', 'Part views on hold ') +
        held.slice(0, 3).join(' / ') + (held.length > 3 ? ' +' + (held.length - 3) : ''));
      const paused = heldPartLabels(data);
      if (paused.length) parts.push(tr('局部暂停 ', 'Parts on hold ') +
        paused.slice(0, 3).join(' / ') + (paused.length > 3 ? ' +' + (paused.length - 3) : ''));
    }
    if (lanes > 1) parts.push(tr(lanes + ' 个作业并行', lanes + ' jobs running'));
    if (data.state === 'RUNNING' && progress?.queuedJobs > 0)
      parts.push(tr(progress.queuedJobs + ' 个作业排队中', 'Jobs queued ' + progress.queuedJobs));
    if (progress?.activeImages > 0) parts.push(tr('正在处理 ' + progress.activeImages + ' 个生图请求', 'Image requests in progress ' + progress.activeImages));
    if (progress?.activeImages > 0 && Array.isArray(progress.imageActivity)) {
      const groups=new Map();
      for (const item of progress.imageActivity.slice(0,8)) {
        const route=label({gemini_image:'Gemini API',openai_image:'OpenAI API',codex:'Codex CLI',antigravity:'Antigravity CLI'},item?.route);
        if (!route || !Number.isSafeInteger(item.seconds) || item.seconds<0) continue;
        const group=groups.get(route)??{views:new Set(),seconds:0};
        const view=viewLabel(item.view);
        if (view) group.views.add(view);
        group.seconds=Math.max(group.seconds,item.seconds);
        groups.set(route,group);
      }
      for (const [route,{views,seconds}] of groups)
        parts.push([route,[...views].join(' / '),seconds+tr(' 秒','s')].filter(Boolean).join(' '));
    }
    if (progress?.activeReviews > 0 && progress.stages?.some(j => j.stage === 'whole_views' && j.kind === 'produce'))
      parts.push(tr('正在检查正视图', 'Checking the front view'));
    const used = data.budget?.used?.jobs, limit = data.budget?.limit?.maxJobs;
    if (Number.isSafeInteger(used) && used >= 0 && (continuousBuild(data) || (Number.isSafeInteger(limit) && limit > 0)))
      parts.push(tr('已用作业 ', 'Jobs used ') + used + (continuousBuild(data) ? '' : '/' + limit));
    const count = data.productionProgress?.imageRequests;
    if (Number.isSafeInteger(count) && count >= 0)
      parts.push(tr('已处理 ' + count + ' 次生图请求', 'Image requests processed ' + count));
    return parts.join(' · ');
  }

  function localizeEntryType(entry) {
    if (!entry || typeof entry !== 'object') return '';
    const map = {
      TaskCreated: tr('创建主控任务', 'Task created'),
      PlanCommitted: tr('冻结生产计划', 'Plan committed'),
      AdvanceAccepted: tr('授权阶段推进', 'Stage advance granted'),
      JobReserved: tr('预留生产作业', 'Job reserved'),
      JobSettled: tr('单阶段作业结算', 'Job settled'),
      ContinuousModelingEnabled: tr('已开启连续制作，按方向和问题分别跟踪返修', 'Continuous production enabled. Repairs are tracked separately for each view and issue.'),
      UnsentImageAttemptReleased: tr('未发出的生图请求已退回制作次数', 'Unsent image request credited back to the stage'),
      OperationSettled: tr('批次操作收尾', 'Operation settled'),
      MilestoneReached: tr('到达里程碑交权点', 'Milestone reached'),
      UserDecision: tr('已记录美术确认决定', 'User decision recorded'),
      UserMessageReceived: tr('收到美术指令', 'Artist message received'),
      InputChangeObserved: tr('检测到原画或比例变更', 'Input drift observed'),
      PlanRevised: tr('更新计划或拆件绑定', 'Plan revised'),
      HeadSelected: tr('切换活动检查点版本', 'Checkpoint selected'),
      VerificationRecorded: tr('完成质量与谱系核验', 'Verification recorded'),
      PublishIntent: tr('登记原子发布暂存', 'Publish intent staged'),
      Published: tr('模型已正式入库发布', 'Published to project'),
      ExportAccepted: tr('独立快照导出已受理', 'Snapshot export queued'),
      ExportSettled: tr('独立快照导出已完成', 'Snapshot export finished'),
      SkillProposed: tr('生成项目组经验候选', 'Team skill proposed'),
      PauseRequested: tr('已请求暂停任务', 'Pause requested'),
      Paused: tr('任务已安全暂停', 'Task paused'),
      LeaseChanged: tr('切换运行时租约代次', 'Runtime lease rotated'),
      Reconciled: tr('断线对账恢复完成', 'State reconciled'),
      TaskForked: tr('已派生局部精修任务', 'Scoped refinement forked'),
      Failed: tr('账本或环境异常冻结', 'Task frozen on error'),
    };
    const label = map[entry.type] || entry.type || 'event';
    const ref = entry.operationId ? ` · op:${String(entry.operationId).slice(0, 8)}` : '';
    const code = entry.code ? ` [${entry.code}]` : '';
    return `#${entry.seq} ${label}${ref}${code}`;
  }

  function previewSrc(preview, taskId = masterPlane.taskId) {
    if (!preview?.blobId || !taskId) return '';
    return `/api/master/preview/${encodeURIComponent(preview.blobId)}?taskId=${encodeURIComponent(taskId)}`;
  }

  function zoomShots(shots, startIndex = 0) {
    const items = (shots || [])
      .filter(s => s?.preview?.blobId)
      .map(s => ({
        url: previewSrc(s.preview),
        label: [s.partId, s.role].filter(Boolean).join(' · ') || tr('预览图', 'Preview'),
      }));
    if (!items.length) return;
    import('./image-zoom.mjs')
      .then(mod => mod.openImageZoom?.(items, Math.max(0, Math.min(startIndex, items.length - 1))))
      .catch(() => {});
  }

  async function refreshMilestoneHandles(decisionId) {
    if (!masterPlane.taskId || !decisionId) return;
    const taskId = masterPlane.taskId;
    try {
      const res = await fetch('/api/master/action', {
        method: 'POST',
        headers: {'Content-Type': 'application/json'},
        body: JSON.stringify({
          taskId: masterPlane.taskId,
          action: 'inspect',
          args: {kind: 'milestone', decisionId},
        }),
      });
      if (!res.ok) return;
      const payload = await res.json();
      if (masterPlane.taskId === taskId && masterPlane.milestone?.decisionId === decisionId &&
          payload?.ok && payload.data?.decision?.decisionId === decisionId) {
        masterPlane.milestone = payload.data.decision;
        if (masterPlane.data?.decision?.decisionId === decisionId) {
          masterPlane.data.decision = payload.data.decision;
        }
        renderMasterPlane();
      }
    } catch {
      // ignore offline
    }
  }

  function createPreviewThumb(shotOrPreview, labelText, decisionId, shotList = null, shotIdx = 0) {
    const preview = shotOrPreview?.preview || shotOrPreview;
    const box = makeEl('div', 'agy-ms-shot');
    if (!preview?.blobId || !masterPlane.taskId) {
      box.className = 'agy-ms-shot missing';
      box.append(
        makeEl('div', 'agy-ms-shot-missing', tr('缺图', 'Missing')),
        makeEl('span', 'agy-ms-shot-lbl', labelText || tr('未生成', 'Unavailable'))
      );
      return box;
    }
    const btn = makeEl('button', 'agy-ms-shot-btn');
    const img = makeEl('img', 'agy-ms-shot-img');
    img.alt = labelText || 'preview';
    img.src = previewSrc(preview);
    img.onerror = () => {
      if (decisionId && !masterPlane.refreshedBlobs.has(preview.blobId)) {
        masterPlane.refreshedBlobs.add(preview.blobId);
        void refreshMilestoneHandles(decisionId);
      } else {
        btn.replaceChildren(makeEl('div', 'agy-ms-shot-missing', tr('预览已过期', 'Preview expired')));
      }
    };
    btn.append(img);
    btn.onclick = () => {
      if (Array.isArray(shotList) && shotList.length) zoomShots(shotList, shotIdx);
      else zoomShots([{preview, role: labelText}], 0);
    };
    box.append(btn, makeEl('span', 'agy-ms-shot-lbl', labelText || ''));
    return box;
  }

  function resumeGate(d = masterPlane.data) {
    const gate = d?.resumeGate;
    return d?.state === 'PAUSED' && gate?.kind === 'resume' &&
      (gate.legacyViewLimit !== true || (!gate.independentPartsOnly && !d.pendingReasons?.includes('NO_PROGRESS'))) &&
      (!viewRoundsSpent(d.stageBudget) || (gate.independentPartsOnly === true && d.stageBudget.stage === 'part_views')) &&
      /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/.test(gate.gateId) ? gate : null;
  }

  function activeMasterGate(d = masterPlane.data) {
    return d?.state === 'PAUSED' ? resumeGate(d) : d?.userGate;
  }

  const tokenCheckLabel = checked => checked
    ? tr('CLI 单任务 Token 预算检测已开启', 'CLI per-job token budget check on')
    : tr('CLI 单任务 Token 预算检测已关闭', 'CLI per-job token budget check off');

  // The status poll rebuilds the pause card. Keep a draft only for this task and gate.
  function tokenChange(gate) {
    if (masterPlane.data?.automaticProduction && resumeTokenDraft?.taskId === masterPlane.taskId &&
        resumeTokenDraft?.gateId === gate.gateId) return resumeTokenDraft.checked;
  }

  function appendResumeTokenCheck(card, gate) {
    const current = masterPlane.data.budget?.tokenBudgetCheck !== false;
    const label = makeEl('label', 'agy-ms-kv-row');
    const input = makeEl('input');
    input.type = 'checkbox';
    input.name = 'tokenBudgetCheck';
    input.checked = tokenChange(gate) ?? current;
    input.disabled = masterPlane.decisionPending;
    input.setAttribute('aria-describedby', 'agyResumeTokenHint');
    const status = makeEl('span');
    status.setAttribute('aria-live', 'polite');
    const update = () => {
      status.textContent = tokenCheckLabel(input.checked);
      status.className = input.checked ? '' : 'agy-tele-pill warn modeling';
    };
    const taskId = masterPlane.taskId;
    input.onchange = () => {
      resumeTokenDraft = input.checked === current ? null : {taskId, gateId: gate.gateId, checked: input.checked};
      update();
    };
    update();
    label.append(input, status);
    const hint = makeEl('p', 'agy-ms-summary', tr(
      '恢复后对后续 CLI 制作任务生效。关闭后超出单次 Token 预留仍可继续，用量照常记录，费用和 Tripo 上限不变。此前失败的产物不会自动采纳。',
      'Applies to future CLI production jobs on resume. When off, jobs can exceed their token reservations. Usage is still recorded and spending and Tripo limits still apply. Previously rejected drafts stay unaccepted.'));
    hint.id = 'agyResumeTokenHint';
    card.append(label, hint);
  }

  function cancelProgressRefresh() {
    if (progressRefresh) clearTimeout(progressRefresh.timer);
    progressRefresh = null;
  }

  // Running SSE entries omit the counters. Coalesce bursts and update only the
  // displayed metrics so a slow response cannot roll back a cursor or a gate.
  function queueProgressRefresh(seq) {
    const {taskId, data} = masterPlane;
    if (!(data?.automaticProduction || data?.autoAdvance) || data.state !== 'RUNNING') return;
    if (progressRefresh && progressRefresh.data !== data) cancelProgressRefresh();
    if (progressRefresh) {
      progressRefresh.latest = seq;
      return;
    }
    const batch = progressRefresh = {data, latest: seq};
    const current = () => progressRefresh === batch && taskId === masterPlane.taskId &&
      data === masterPlane.data && data.state === 'RUNNING';
    batch.timer = setTimeout(async () => {
      let followUp = false;
      try {
        if (!current()) return;
        const cursor = masterPlane.lastCursorSeq;
        const res = await fetch(`/api/master/status?taskId=${encodeURIComponent(taskId)}&afterSeq=${cursor}&limit=1`, {cache: 'no-store'});
        if (!res.ok || !current()) return;
        const reply = await res.json();
        if (!current() || !reply?.ok || reply.taskId !== taskId || reply.data?.state !== 'RUNNING' ||
            !Number.isInteger(reply.seq) || reply.seq < cursor) return;
        followUp = batch.latest > reply.seq;
        if (reply.data.productionProgress) data.productionProgress = reply.data.productionProgress;
        if (reply.data.budget) data.budget = reply.data.budget;
        renderActiveSession();
      } catch {
        // A later event or a manual refresh can recover from a failed request.
      } finally {
        if (progressRefresh === batch) {
          progressRefresh = null;
          if (followUp) queueProgressRefresh(batch.latest);
        }
      }
    }, 200);
  }

  async function refreshMasterStatus({taskId = null, resetCursor = false} = {}) {
    cancelProgressRefresh();
    const token = ++masterFetchSeq;
    try {
      const targetTask = taskId || masterPlane.taskId || '';
      let cursor = resetCursor ? 0 : masterPlane.lastCursorSeq;
      let latestReply = null;
      let hasRemainingPages = false;
      const collectedEvents = [];

      for (let page = 0; page < 2048; page++) {
        const qsParts = [];
        if (targetTask) qsParts.push(`taskId=${encodeURIComponent(targetTask)}`);
        qsParts.push(`afterSeq=${encodeURIComponent(String(cursor))}`, 'limit=100');
        const res = await fetch(`/api/master/status?${qsParts.join('&')}`, {cache: 'no-store'});
        if (!res.ok) {
          if (res.status === 404) {
            if (token !== masterFetchSeq) return;
            masterPlane.taskId = null;
            masterPlane.data = null;
            masterPlane.milestone = null;
            masterPlane.lastCursorSeq = 0;
            masterPlane.eventBuffer = [];
            renderMasterPlane();
          }
          return false;
        }
        const reply = await res.json();
        if (token !== masterFetchSeq) return false;
        if (!reply?.ok || !reply.taskId || !reply.data) {
          masterPlane.projectId = reply?.projectId || null;
          masterPlane.taskId = null;
          masterPlane.data = null;
          masterPlane.milestone = null;
          masterPlane.lastCursorSeq = 0;
          masterPlane.eventBuffer = [];
          renderMasterPlane();
          return false;
        }
        latestReply = reply;
        if (Array.isArray(reply.data.events)) {
          for (const ev of reply.data.events) collectedEvents.push(ev);
        }
        const nextCursor = Number.isInteger(reply.data.nextSeq)
          ? reply.data.nextSeq
          : (Array.isArray(reply.data.events) && reply.data.events.length
              ? Math.max(cursor, ...reply.data.events.map(e => Number(e?.seq) || 0))
              : cursor);
        hasRemainingPages = Boolean(reply.data.hasMore);
        if (!hasRemainingPages) {
          cursor = nextCursor;
          break;
        }
        if (nextCursor <= cursor) break;
        cursor = nextCursor;
      }

      if (!latestReply || token !== masterFetchSeq) return false;
      if (masterPlane.taskId === latestReply.taskId && ['RUNNING','PAUSING'].includes(masterPlane.data?.state) &&
          latestReply.seq < masterPlane.lastCursorSeq) return false;
      if (resetCursor || (masterPlane.taskId && masterPlane.taskId !== latestReply.taskId)) {
        masterPlane.draftBomOverrides.clear();
        masterPlane.refreshedBlobs.clear();
        masterPlane.archivedCards = [];
        masterPlane.eventBuffer = [];
      }
      if (
        masterPlane.milestone &&
        (!latestReply.data.decision || latestReply.data.decision.decisionId !== masterPlane.milestone.decisionId)
      ) {
        const prev = masterPlane.milestone;
        // Resume can move through DECISION before the next job starts. A rejected
        // draft is never a passed milestone, even after the pause has cleared.
        if (!prev.evidence?.draftStall && !masterPlane.archivedCards.some(c => c.decisionId === prev.decisionId)) {
          masterPlane.archivedCards.push(prev);
          if (masterPlane.archivedCards.length > 6) masterPlane.archivedCards.shift();
        }
        masterPlane.draftBomOverrides.clear();
      }

      if (collectedEvents.length) {
        const bySeq = new Map(masterPlane.eventBuffer.map(ev => [ev.seq, ev]));
        for (const ev of collectedEvents) {
          if (Number.isInteger(ev?.seq)) bySeq.set(ev.seq, ev);
          if (ev?.type === 'SkillProposalRecorded' && ev.proposalId && !masterPlane.skillProposals.some(p => p.proposalId === ev.proposalId)) {
            masterPlane.skillProposals.push({
              proposalId: ev.proposalId,
              title: ev.title || ev.skillId || '',
              summary: ev.summary || '',
              stage: ev.stage || '',
            });
          }
        }
        masterPlane.eventBuffer = [...bySeq.values()].sort((a, b) => a.seq - b.seq).slice(-2000);
        latestReply.data = {...latestReply.data, events: masterPlane.eventBuffer};
      }

      masterPlane.projectId = latestReply.projectId;
      masterPlane.taskId = latestReply.taskId;
      masterPlane.revision = latestReply.revision;
      masterPlane.seq = latestReply.seq;
      // Never skip unpaginated sequence ranges if page cap stopped while hasMore was still true
      masterPlane.lastCursorSeq = hasRemainingPages ? cursor : Math.max(cursor, latestReply.seq || 0);
      masterPlane.data = latestReply.data;
      masterPlane.runtimeSummary = latestReply.runtimeSummary || null;
      masterPlane.milestone = latestReply.data.decision || null;

      if (masterPlane.milestone?.decisionId) {
        void refreshMilestoneHandles(masterPlane.milestone.decisionId);
      }
      // The running banner and composer also depend on the ledger state.
      renderActiveSession();
      return true;
    } catch {
      // ignore when no active project or server offline
      return false;
    }
  }

  async function submitTrustedDecision({option, scope, maxCostMicros, patch, decisionSnapshot}) {
    if (masterPlane.decisionPending || !masterPlane.taskId || !masterPlane.data) return;
    const gate = activeMasterGate(masterPlane.data);
    const dec = decisionSnapshot || masterPlane.milestone;
    if (!gate?.gateId || (option === 'resume' && !resumeGate())) {
      hooks.toast?.(tr('当前没有待确认的门禁项，正在刷新最新状态…', 'No pending confirmation gate; refreshing status…'));
      await refreshMasterStatus({resetCursor: false});
      return;
    }
    const effScope = scope || gate.kind;
    const tokenBudgetCheck = option === 'resume' ? tokenChange(gate) : undefined;
    const effMaxCost = Number.isSafeInteger(maxCostMicros)
      ? maxCostMicros
      : effScope === 'fee'
        ? (Number.isSafeInteger(masterPlane.data?.budget?.limit?.maxCostMicros) ? masterPlane.data.budget.limit.maxCostMicros : 0)
        : undefined;
    masterPlane.decisionPending = true;
    renderMasterPlane();
    try {
      const body = {
        type: 'UserDecision',
        taskId: masterPlane.taskId,
        ...(gate.gateId ? {gateId: gate.gateId} : {}),
        decisionId: gate.decisionId ?? dec?.decisionId ?? null,
        evidenceDigest: gate.evidenceDigest || dec?.evidenceDigest || masterPlane.data.inputDigest,
        revision: masterPlane.revision,
        option,
        ...(tokenBudgetCheck !== undefined && {tokenBudgetCheck}),
        ...(effScope ? {scope: effScope} : {}),
        ...(Number.isSafeInteger(effMaxCost) ? {maxCostMicros: effMaxCost} : {}),
        ...(patch ? {patch} : {}),
      };
      const res = await fetch('/api/master/event', {
        method: 'POST',
        headers: {'Content-Type': 'application/json'},
        body: JSON.stringify(body),
      });
      const reply = await res.json().catch(() => ({}));
      if (!res.ok || reply?.ok === false) {
        const errCode = reply?.error?.code || `HTTP_${res.status}`;
        hooks.toast?.(
          res.status === 409
            ? tr(`状态已更新 (${errCode})，已自动刷新最新确认卡`, `State updated (${errCode}); refreshed milestone card`)
            : `${errCode}: ${reply?.error?.message || tr('提交决定失败', 'Decision failed')}`
        );
      } else {
        hooks.toast?.(tr('✓ 已提交确认决定', '✓ Confirmation submitted'));
        hooks.refreshAgentFlow?.();
      }
    } catch (err) {
      hooks.toast?.(err?.message || String(err));
    } finally {
      masterPlane.decisionPending = false;
      await refreshMasterStatus({resetCursor: false});
    }
  }

  async function invokeMasterAction(action, args = {}, extra = {}) {
    if (!masterPlane.taskId) return null;
    const res = await fetch('/api/master/action', {
      method: 'POST',
      headers: {'Content-Type': 'application/json'},
      body: JSON.stringify({
        taskId: masterPlane.taskId,
        action,
        args,
        expectedRevision: masterPlane.revision,
        ...extra,
      }),
    });
    const reply = await res.json().catch(() => ({}));
    if (!res.ok || reply?.ok === false) {
      throw new Error(reply?.error?.message || reply?.error?.code || `HTTP ${res.status}`);
    }
    return reply;
  }

  function renderTelemetryBar() {
    const d = masterPlane.data;
    if (!d || !masterPlane.taskId) {
      telemetryBar.hidden = true;
      telemetryBar.replaceChildren();
      return;
    }
    telemetryBar.hidden = false;
    telemetryBar.replaceChildren();

    const rt = masterPlane.runtimeSummary || {};
    const trackTxt = (d.track || rt.track || 'cli').toUpperCase();
    const visionOk = rt.visionTested === true;
    const groupTxt = rt.projectGroupId || tr('默认项目组', 'Default Group');
    const meter = d.budget;

    const addPill = (text, cls = 'agy-tele-pill') => {
      telemetryBar.append(makeEl('span', cls, text));
    };

    addPill(`${tr('轨道', 'Track')}: ${trackTxt}`, 'agy-tele-pill accent');
    const visionPill = makeEl(
      'span',
      `agy-tele-pill ${visionOk ? 'ok' : 'warn'}`,
      visionOk
        ? tr('👁 视觉已验 ✓', '👁 Vision ✓')
        : cliProbing
          ? tr('⏳ 正在实测 CLI…', '⏳ Probing CLI…')
          : tr('👁 视觉待检', '👁 Vision Untested')
    );
    if (!visionOk && trackTxt === 'CLI') {
      visionPill.style.cursor = cliProbing ? 'wait' : 'pointer';
      visionPill.title = rt.reason
        ? `${rt.reason} · ${tr('点击立即执行四角色 MCP 与看图实测', 'Click to run 4-role MCP & vision probe')}`
        : tr('点击立即执行四角色 MCP 与看图实测', 'Click to run 4-role MCP & vision probe');
      visionPill.onclick = () => {
        if (!cliProbing) void runInlineCliProbe({resumeAfter: false});
      };
    }
    telemetryBar.append(visionPill);
    addPill(`🏷 ${groupTxt}`);
    addPill(`${tr('状态', 'State')}: ${localizeMasterState(d.state)}`, `agy-tele-pill state-${String(d.state || '').toLowerCase()}`);
    if (d.automaticProduction) {
      const checked = meter?.tokenBudgetCheck !== false;
      addPill(tokenCheckLabel(checked), checked ? 'agy-tele-pill ok modeling' : 'agy-tele-pill warn modeling');
    }
    if (d.confirmEachStage || d.autoAdvance) addPill(d.confirmEachStage
      ? tr('每阶段确认','Confirm each stage') : tr('自动推进','Auto-advance'));
    const cfg=d.modelingSettings;
    if (cfg) {
      const parallel=Math.min(cfg.concurrency,meter?.limit?.maxParallel ?? cfg.concurrency);
      // A running task owns its route, including pre-mode snapshots which used the full pipeline.
      const clay=cfg.deliveryMode==='assembled_clay';
      const summary=[
        clay ? tr('纯白模 · 装配与终审','Assembled clay · final review') : tr('完整模型 · 上色与材质','Full model · color and materials'),
        cfg.parts && tr(cfg.parts+' 件',cfg.parts+' parts'),
        cfg.faces && tr(cfg.faces+' 面',cfg.faces+' faces'),
        cfg.clayThreshold && tr('白模 ≥'+cfg.clayThreshold,'Clay ≥'+cfg.clayThreshold),
        parallel>0 && tr('部件或整机视图并发上限 '+parallel,'Parallel parts or whole-model views up to '+parallel),
        cfg.topology==='quad' && tr('四边面','Quad'),
        clay || cfg.localModelingOnly ? tr('本地 Blender','Local Blender') :
          tr('硬表面上色 ','Hard surface color ')+(cfg.hardSurfaceColoring==='blender'?'Blender':'Tripo'),
        cfg.automatic && tr('自动低模','Auto low-poly'),
      ].filter(Boolean);
      addPill(summary.join(' · '),'agy-tele-pill modeling');
    }

    if (meter?.limit && meter?.used && meter?.reserved) {
      if (continuousBuild(d)) {
        addPill(continuousLabel(), 'agy-tele-pill accent');
        const used = meter.used;
        addPill(`${tr('已用作业', 'Jobs used')} ${used.jobs ?? 0} · ${tr('决策轮', 'Turns')} ${used.decisionTurns ?? 0}`);
        addPill(`${tr('已用请求', 'Requests used')} ${used.modelRequests ?? 0} · ${tr('工具调用', 'Tool calls')} ${used.toolCalls ?? 0}`);
        addPill(`${tr('图像（含审核输入）', 'Images incl. review inputs')} ${used.images ?? 0}`);
      } else {
        const rem = (limKey, useKey) => Math.max(0, (meter.limit[limKey] || 0) - (meter.used[useKey] || 0) - (meter.reserved[useKey] || 0));
        addPill(`${tr('决策轮', 'Turns')} ${rem('maxDecisionTurns', 'decisionTurns')}/${meter.limit.maxDecisionTurns}`);
        addPill(`${tr('请求', 'Reqs')} ${rem('maxModelRequests', 'modelRequests')}`);
        addPill(`${tr('工具', 'Tools')} ${rem('maxToolCalls', 'toolCalls')}`);
        addPill(`${tr('剩余作业', 'Jobs left')} ${rem('maxJobs', 'jobs')}/${meter.limit.maxJobs}`);
        addPill(`${tr('图像余量', 'Images left')} ${rem('maxImages', 'images')}`);
      }
      if (Number.isSafeInteger(meter.limit.maxTripoCalls)) {
        const reserved = meter.reserved.tripoCalls > 0 ? ` (+${meter.reserved.tripoCalls})` : '';
        addPill(`Tripo ${meter.used.tripoCalls ?? 0}${reserved}/${meter.limit.maxTripoCalls}`);
      }
      const usedCost = formatUsdMicros(meter.used.costMicros || 0);
      const rsvCost = meter.reserved.costMicros > 0 ? ` (+${formatUsdMicros(meter.reserved.costMicros)})` : '';
      const costLimit = (continuousBuild(d) || meter.imageApi) && Number.isSafeInteger(meter.limit.maxCostMicros) ? '/' + formatUsdMicros(meter.limit.maxCostMicros) : '';
      addPill(`${meter.imageApi ? tr('其他费用','Other costs') : tr('费用', 'Cost')} ${usedCost}${rsvCost}${costLimit}`);
      if (meter.imageApi) {
        const pool=meter.imageApi;
        addPill(imageBudgetLabel(pool),'agy-tele-pill accent modeling');
        if (pool.limitMicros>0 && pool.availableMicros<imageAttemptMicros && d.budgetIssue!=='image' && !['COMPLETED','FAILED'].includes(d.state)) {
          addPill(tr('可用生图额度不足 $0.50 · 仅用已配置的 CLI','Under $0.50 available for images · Configured CLI only'),'agy-tele-pill warn modeling');
        }
      }
    }
  }

  function renderInputsBar() {
    const d = masterPlane.data;
    const list = Array.isArray(d?.inputs) ? d.inputs : [];
    if (!d || !list.length) {
      inputsBar.hidden = true;
      inputsBar.replaceChildren();
      return;
    }
    inputsBar.hidden = false;
    inputsBar.replaceChildren();
    const drifted = d.observedDigest && d.inputDigest && d.observedDigest !== d.inputDigest;
    if (drifted) {
      inputsBar.append(makeEl('span', 'agy-input-chip drift', tr('⚠ 原画、拆件遮罩或比例已变更，需确认换版', '⚠ Input changed; confirm revision')));
    }
    for (const inp of list) {
      const isRuler = inp.role === 'proportion_ruler_guide';
      const isPrimary = inp.primary === true && inp.role === 'source_image';
      const cls = isPrimary
        ? 'agy-input-chip primary'
        : isRuler
          ? 'agy-input-chip ruler'
          : inp.injected
            ? 'agy-input-chip seen'
            : 'agy-input-chip unseen';
      const prefix = isPrimary
        ? tr('🖼 主图', '🖼 Primary')
        : inp.role==='mask_ref' ? tr('拆件遮罩', 'Part mask')
        : isRuler
          ? tr('📏 比例尺', '📏 Ruler')
          : inp.injected
            ? tr('✓ 参考', '✓ Ref')
            : tr('◌ 未看参考', '◌ Unread Ref');
      const chip = makeEl('span', cls, `${prefix}: ${inp.label || inp.inputId}`);
      chip.title = `${inp.role} · ${inp.width || 0}×${inp.height || 0}`;
      inputsBar.append(chip);
    }
  }

  function appendGateActions(card, dec, buttons) {
    const d = masterPlane.data;
    const gate = activeMasterGate(d);
    const liveDecId = d?.decision?.decisionId ?? null;
    const targetDecId = dec ? (dec.decisionId ?? null) : liveDecId;
    const isLive = Boolean(d) && liveDecId === targetDecId;
    const bar = makeEl('div', 'agy-ms-actions');
    if (gate?.question && isLive) {
      const question=gate.kind==='stage'?tr('本阶段已通过审核，确认继续？','This stage passed review. Continue?'):
        gate.forImages?tr('仅有付费生图渠道可用，每次请求预留 0.50 美元。是否授权本次任务的费用上限？',
          'Only paid image routes are available. Each request reserves $0.50. Authorize the task spending limit?'):gate.question;
      card.append(makeEl('div', 'agy-ms-question', `💬 ${question}`));
    }
    for (const spec of buttons) {
      const btn = makeEl('button', `ng-btn ${spec.variant || ''}`.trim(), spec.label);
      const stale = !isLive || (spec.requiresGate !== false && !gate);
      btn.disabled = Boolean(masterPlane.decisionPending || spec.disabled || stale);
      btn.onclick = spec.onClick;
      bar.append(btn);
    }
    card.append(bar);
  }

  function renderBomReadyCard(dec, readOnly = false) {
    const ev = dec.evidence || {};
    const card = makeEl('section', `agy-ms-card bom ${readOnly ? 'readonly' : ''}`.trim());
    const head = makeEl('div', 'agy-ms-head');
    head.append(
      makeEl('strong', '', tr('📋 拆件清单与工艺确认卡 (BOM_READY)', '📋 Part Breakdown & Route Confirmation (BOM_READY)')),
      makeEl(
        'span',
        `sys-tag ${ev.requiresConfirmation ? 'warn' : 'ok'}`,
        readOnly
          ? tr('已归档记录', 'Archived')
          : ev.requiresConfirmation
            ? tr('需美术确认', 'Confirmation Required')
            : tr('自动放行就绪', 'Auto-Ready')
      )
    );
    card.append(head);

    if (ev.summary) card.append(makeEl('p', 'agy-ms-summary', ev.summary));

    const metaRow = makeEl('div', 'agy-ms-kv-row');
    if (Array.isArray(ev.dimensions)) {
      metaRow.append(makeEl('span', 'agy-ms-kv', `${tr('整机尺寸', 'Dimensions')}: ${ev.dimensions.join(' × ')} ${ev.units || 'm'}`));
    }
    const continuous = continuousBuild(masterPlane.data);
    if (ev.estimate) {
      metaRow.append(
        makeEl('span', 'agy-ms-kv', continuous ? `${tr('预计作业', 'Estimated jobs')} ${ev.estimate.jobs ?? 0}` :
          `${tr('预计作业 / 可用', 'Jobs / available')} ${ev.estimate.jobs ?? 0} / ${ev.estimate.availableJobs ?? masterPlane.data?.budget?.limit?.maxJobs ?? '—'}`),
        makeEl('span', 'agy-ms-kv', `${ev.estimate.imageStages==null?tr('生图阶段','Image stages'):tr('目标图','Target images')} ${ev.estimate.images ?? 0}`),
        makeEl('span', 'agy-ms-kv', `${tr('Tripo 调用 / 上限', 'Tripo calls / limit')} ${ev.estimate.tripoCalls ?? 0} / ${masterPlane.data?.budget?.limit?.maxTripoCalls ?? '—'}`),
        makeEl('span', 'agy-ms-kv', `${masterPlane.data?.budget?.imageApi ? tr('其他费用上限','Non-image limit') : tr('任务费用上限', 'Task cost limit')} ${formatUsdMicros(masterPlane.data?.budget?.limit?.maxCostMicros ?? ev.estimate.costMicros)}`)
      );
      if (masterPlane.data?.budget?.imageApi)
        metaRow.append(makeEl('span','agy-ms-kv',imageBudgetLabel(masterPlane.data.budget.imageApi)));
    }
    card.append(metaRow);
    if (ev.estimate?.imageStages!=null && ev.estimate.images>0) card.append(makeEl('div','agy-ms-desc',
      tr('部件四视图优先用一次请求生成 2×2 联图，计 4 张目标图。按方向补画或重试会增加请求数。',
        'A 2×2 sheet can produce four target views of a part in one request. Individual redraws and retries use extra requests.')));
    const available=ev.estimate?.availableJobs ?? masterPlane.data?.budget?.limit?.maxJobs;
    const budget=masterPlane.data?.budget;
    if (masterPlane.data?.automaticProduction && ev.estimate?.tripoCalls>budget?.limit?.maxTripoCalls-(budget?.used?.tripoCalls??0)-(budget?.reserved?.tripoCalls??0))
      card.append(makeEl('div','agy-ms-defect',tr('Tripo 剩余额度不足，已暂停。新建任务时可将 Tripo 设为 0 改用 Blender，或增加调用次数。','Not enough Tripo calls. Start a new task with 0 for Blender or a higher Tripo limit.')));
    if (!readOnly && !continuous && ev.estimate?.jobs>available) card.append(makeEl('div','agy-ms-defect',
      tr('预计作业超过可用次数，重试还会占用作业。可精简拆件或使用更高作业上限新建任务。','The estimate exceeds available jobs. Retries also use jobs. Simplify the plan or start with a higher job limit.')));

    if (Array.isArray(ev.ambiguities) && ev.ambiguities.length) {
      const ambBox = makeEl('div', 'agy-ms-alert warn');
      ambBox.append(makeEl('strong', '', tr('⚠ 待澄清歧义：', '⚠ Ambiguities to clarify:')));
      for (const item of ev.ambiguities) ambBox.append(makeEl('div', '', `• ${item}`));
      card.append(ambBox);
    }

    const wrap = makeEl('div', 'agy-ms-table-wrap');
    const tbl = makeEl('table', 'agy-ms-table');
    const thead = makeEl('thead');
    const htr = makeEl('tr');
    for (const col of [
      tr('部件 / 名称', 'Part / Name'),
      tr('尺寸 / 比例', 'Size / Ratio'),
      tr('安装与变换', 'Mount & Transform'),
      tr('镜像', 'Mirror'),
      tr('表面与路线', 'Surface & Route'),
    ]) {
      htr.append(makeEl('th', '', col));
    }
    thead.append(htr);
    const tbody = makeEl('tbody');

    for (const p of ev.parts || []) {
      const trRow = makeEl('tr');
      const tdName = makeEl('td');
      tdName.append(makeEl('strong', '', p.name || p.id), makeEl('div', 'agy-ms-sub', p.id));
      if (p.description) tdName.append(makeEl('div', 'agy-ms-desc', p.description));

      const tdSize = makeEl('td');
      const dimTxt = Array.isArray(p.dimensions) ? `${p.dimensions.join('×')}m` : (p.size ? `${p.size}m` : '—');
      const relTxt = Number.isFinite(p.relativeSize) ? ` (${Math.round(p.relativeSize * 100)}%)` : '';
      tdSize.textContent = `${dimTxt}${relTxt}`;

      const tdMount = makeEl('td');
      const posTxt = Array.isArray(p.placement?.position) ? `[${p.placement.position.join(', ')}]` : '[0,0,0]';
      const sclTxt = Number.isFinite(p.placement?.scale) ? ` ×${p.placement.scale}` : '';
      tdMount.append(
        makeEl('div', '', p.mountBase || tr('默认原点', 'Origin')),
        makeEl('div', 'agy-ms-sub', `${posTxt}${sclTxt}`)
      );

      const tdMirror = makeEl('td', '', p.mirrorOf ? `${p.mirrorOf} (${p.mirrorAxis || 'x'})` : '—');

      const tdRoute = makeEl('td');
      const curSurface = masterPlane.draftBomOverrides.get(p.id) || p.surfaceType || 'hard_surface';
      if (!readOnly && !p.mirrorOf) {
        const sel = makeEl('select', 'ng-select agy-ms-route-sel');
        const optOrg = makeEl('option', '', masterPlane.data?.modelingSettings?.localModelingOnly
          ? tr('🫧 柔体 → Blender','🫧 Organic → Blender') : tr('🫧 柔体 → Tripo', '🫧 Organic → Tripo'));
        optOrg.value = 'organic';
        const optHard = makeEl('option', '', tr('⚙️ 硬表面 → Blender', '⚙️ Hard → Blender'));
        optHard.value = 'hard_surface';
        sel.append(optOrg, optHard);
        sel.value = curSurface;
        sel.onchange = () => {
          if (sel.value === p.surfaceType) masterPlane.draftBomOverrides.delete(p.id);
          else masterPlane.draftBomOverrides.set(p.id, sel.value);
          renderMasterPlane();
        };
        tdRoute.append(sel);
      } else {
        tdRoute.append(makeEl('span', 'agy-ms-badge', curSurface === 'organic' ? tr('🫧 柔体', '🫧 Organic') : tr('⚙️ 硬表面', '⚙️ Hard')));
      }
      const routeTxt = (p.route || []).map(localizeStage).join(' → ');
      if (routeTxt) tdRoute.append(makeEl('div', 'agy-ms-sub', routeTxt));

      trRow.append(tdName, tdSize, tdMount, tdMirror, tdRoute);
      tbody.append(trRow);
    }
    tbl.append(thead, tbody);
    wrap.append(tbl);
    card.append(wrap);

    if (!readOnly) {
      const hasDraftChanges = masterPlane.draftBomOverrides.size > 0;
      const isAnalysisOnly = masterPlane.data?.userGate?.kind === 'production' &&
        (masterPlane.data?.intent === 'analysis_only' || !(dec.allowed || []).includes('advance'));
      appendGateActions(card, dec, [
        ...(hasDraftChanges
          ? [{
              label: tr(`✏️ 提交路线修订草案 (${masterPlane.draftBomOverrides.size} 件)`, `✏️ Submit Route Draft (${masterPlane.draftBomOverrides.size})`),
              variant: 'amber',
              onClick: () => {
                const changedIds = [...masterPlane.draftBomOverrides.keys()];
                const uniqueSurfaces = new Set(masterPlane.draftBomOverrides.values());
                const reason = tr('美术在确认卡调整部件表面工艺路线', 'Artist adjusted surface route on BOM card');
                const patch = uniqueSurfaces.size === 1
                  ? {
                      kind: 'route',
                      partIds: changedIds,
                      surfaceType: [...uniqueSurfaces][0],
                      reason,
                    }
                  : {
                      kind: 'bom',
                      summary: ev.summary || reason,
                      ...(Array.isArray(ev.dimensions) ? {dimensions: ev.dimensions} : {}),
                      ...(ev.units ? {units: ev.units} : {}),
                      parts: (ev.parts || []).map(p => {
                        const item = {
                          id: p.id,
                          name: p.name || p.id,
                          surfaceType: masterPlane.draftBomOverrides.get(p.id) || p.surfaceType || 'hard_surface',
                        };
                        if (p.description) item.description = p.description;
                        if (p.mountBase) item.mountBase = p.mountBase;
                        if (Array.isArray(p.dimensions)) item.dimensions = p.dimensions;
                        if (Number.isFinite(p.size)) item.size = p.size;
                        if (Number.isFinite(p.relativeSize)) item.relativeSize = p.relativeSize;
                        if (p.placement) item.placement = p.placement;
                        if (p.mirrorOf) {
                          item.mirrorOf = p.mirrorOf;
                          item.surfaceType = masterPlane.draftBomOverrides.get(p.mirrorOf) || item.surfaceType;
                        }
                        if (p.mirrorAxis) item.mirrorAxis = p.mirrorAxis;
                        return item;
                      }),
                      reason,
                    };
                return submitTrustedDecision({
                  option: 'revise',
                  decisionSnapshot: dec,
                  patch,
                });
              },
            }]
          : []),
        {
          label: isAnalysisOnly ? tr('🚀 转为生产并开工', '🚀 Convert to Production & Start') : tr('✓ 确认方案并开工', '✓ Approve BOM & Start'),
          variant: 'emerald',
          disabled: hasDraftChanges,
          onClick: () => submitTrustedDecision({
            option: isAnalysisOnly ? 'start' : 'approve',
            maxCostMicros: Number.isSafeInteger(ev.estimate?.costMicros)
              ? ev.estimate.costMicros
              : (Number.isSafeInteger(masterPlane.data?.budget?.limit?.maxCostMicros) ? masterPlane.data.budget.limit.maxCostMicros : 0),
            decisionSnapshot: dec,
          }),
        },
        {
          label: tr('💬 请求修订拆件', '💬 Request Revision'),
          onClick: () => {
            followupInput.focus();
            return submitTrustedDecision({option: 'revise', decisionSnapshot: dec});
          },
        },
      ]);
    }
    return card;
  }

  function renderWholeViewsCard(dec, readOnly = false) {
    const ev = dec.evidence || {};
    const card = makeEl('section', `agy-ms-card views ${readOnly ? 'readonly' : ''}`.trim());
    const head = makeEl('div', 'agy-ms-head');
    head.append(
      makeEl('strong', '', tr('🧭 整机正交视图门禁卡 (WHOLE_VIEWS_READY)', '🧭 Whole-Model Orthographic Views (WHOLE_VIEWS_READY)')),
      makeEl('span', `sys-tag ${ev.gatePassed ? 'ok' : 'warn'}`, ev.gatePassed ? tr('视图门通过 ✓', 'Gate Passed ✓') : tr('存在缺项或冲突', 'Gate Blocked'))
    );
    card.append(head);

    const metaRow = makeEl('div', 'agy-ms-kv-row');
    metaRow.append(
      makeEl('span', 'agy-ms-kv', `${tr('要求视角', 'Required')}: ${(ev.required || []).join(', ') || '—'}`),
      makeEl('span', 'agy-ms-kv', `${tr('缺失视角', 'Missing')}: ${(ev.missing || []).length ? ev.missing.join(', ') : tr('无', 'None')}`),
      makeEl('span', 'agy-ms-kv', `${tr('比例尺摘要', 'Ruler')}: ${ev.rulerDigest ? ev.rulerDigest.slice(0, 10) : tr('未启用', 'Off')}`)
    );
    card.append(metaRow);

    if (Array.isArray(ev.conflicts) && ev.conflicts.length) {
      const box = makeEl('div', 'agy-ms-alert warn');
      for (const c of ev.conflicts) box.append(makeEl('div', '', `⚠ ${c}`));
      card.append(box);
    }

    const grid = makeEl('div', 'agy-ms-shots-grid');
    const shots = Array.isArray(ev.views) ? ev.views : [];
    const byRole = new Map(shots.map((s, idx) => [s.role, {s, idx}]));
    const rolesToShow = [...new Set([...(ev.required || []), ...shots.map(s => s.role)])];
    for (const role of rolesToShow) {
      const found = byRole.get(role);
      grid.append(createPreviewThumb(found?.s || null, role, dec.decisionId, shots, found?.idx || 0));
    }
    card.append(grid);

    if (!readOnly) {
      appendGateActions(card, dec, [
        {
          label: tr('✓ 确认整机视图并继续分件', '✓ Approve Views & Continue'),
          variant: 'emerald',
          disabled: !ev.gatePassed || (ev.missing || []).length > 0,
          onClick: () => submitTrustedDecision({option: 'approve', decisionSnapshot: dec}),
        },
        {
          label: tr('🔄 请求重绘视图', '🔄 Request Redraw'),
          variant: 'amber',
          onClick: () => submitTrustedDecision({option: 'revise', decisionSnapshot: dec}),
        },
      ]);
    }
    return card;
  }

  function renderStageReadyCard(dec, readOnly) {
    const {stage,affected=[],renders=[]}=dec.evidence || {};
    const card=makeEl('section', 'agy-ms-card views'+(readOnly?' readonly':''));
    const head=makeEl('div','agy-ms-head');
    head.append(makeEl('strong','',localizeStage(stage)),
      makeEl('span','sys-tag ok',tr('审核通过','Review passed')));
    card.append(head,makeEl('div','agy-ms-summary',tr('本阶段部件','Parts in this stage')+' · '+affected.join(' / ')));
    if (renders.length) {
      const grid=makeEl('div','agy-ms-shots-grid');
      renders.forEach((shot,i)=>grid.append(createPreviewThumb(shot,[shot.partId,shot.role].filter(Boolean).join(' · '),dec.decisionId,renders,i)));
      card.append(grid);
    }
    if (!readOnly) appendGateActions(card,dec,[
      {label:tr('✓ 确认并继续','✓ Approve & continue'),variant:'emerald',
        onClick:()=>submitTrustedDecision({option:'approve',decisionSnapshot:dec})},
      {label:tr('暂停','Pause'),onClick:()=>submitTrustedDecision({option:'reject',decisionSnapshot:dec})},
    ]);
    return card;
  }

  function renderBatchExceptionCard(dec, readOnly = false) {
    const ev = dec.evidence || {};
    const card = makeEl('section', `agy-ms-card exception ${readOnly ? 'readonly' : ''}`.trim());
    const blocked=dec.decisionId===masterPlane.milestone?.decisionId?masterPlane.data?.blockedStages || []:[];
    const roots=blocked.filter(row=>!row.partId).map(row=>localizeStage(row.stage));
    const failed=[...(ev.failed||[]),...roots];
    const reasons=dec.reasons || (!readOnly && masterPlane.data?.pendingReasons) || [];
    const budgetBlocked = !readOnly && (reasons.includes('BUDGET_EXHAUSTED') || hasBudgetBlock(masterPlane.data));
    const head = makeEl('div', 'agy-ms-head');
    head.append(
      makeEl('strong', '', tr('⚠ 并行批次异常与对照卡 (BATCH_EXCEPTION)', '⚠ Parallel Batch Exception (BATCH_EXCEPTION)')),
      makeEl('span', 'sys-tag warn', failed.length ? `${failed.length} ${tr('项受阻', 'blocked')}` : tr('阶段受阻','Stage blocked'))
    );
    card.append(head);

    const visibleReasons = dec.decisionId === masterPlane.milestone?.decisionId
      ? visibleBudgetReasons(masterPlane.data, reasons) : reasons;
    if (visibleReasons.length) card.append(makeEl('div','agy-ms-defect',visibleReasons.join(' · ')));
    const imageFailures = [...new Set(blocked.map(row=>row.imageFailure).filter(Boolean))];
    for (const code of imageFailures) {
      const message = label({
        '503': tr('生图服务暂时不可用（503）。', 'The image service is temporarily unavailable (503).'),
        '429': tr('生图请求已限流（429）。', 'Image requests were rate limited (429).'),
        quota: tr('生图渠道的额度不足。请检查当前 CLI 的可用额度。', 'Check the available quota for the selected image CLI.'),
        permission: tr('AGY 拒绝了生图工具的权限。请检查工具权限后再继续。', 'AGY denied the image tool permission. Check permissions before resuming.'),
        image_tool: tr('AGY 原生生图工具不可用。请检查生图渠道后再继续。', 'The native AGY image tool is unavailable. Check the image route before resuming.'),
        reference_limit: tr('AGY 拒绝了参考图数量。请检查 CLI 版本及生图渠道后再继续。', 'AGY rejected the number of references. Check the CLI version and image route before resuming.'),
        no_image: tr('生图 CLI 未返回可用图片。请检查生图渠道和工具权限。', 'The image CLI returned no usable image. Check the image route and tool permissions.'),
        api_auth: tr('生图 API 拒绝访问。请核对渠道的密钥和模型权限。', 'Image API access denied. Check the key and model permissions.'),
        api_rejected: tr('生图 API 返回错误。请核对模型、接口和参考图限制。', 'The image API returned an error. Check the model, endpoint and reference limits.'),
        api_no_image: tr('生图 API 已回复，但没有可用图片。已停止自动重试，以免重复计费。', 'The image API replied without an image. Automatic retries stopped to avoid duplicate charges.'),
        api_url: tr('生图 API 只返回了图片链接。请将渠道设置为直接返回图片数据。', 'The image API returned only a link. Configure the route to return inline image data.'),
      }, code);
      if (message) card.append(makeEl('p','agy-ms-summary',message));
    }
    if (budgetBlocked) card.append(makeEl('p','agy-ms-summary',budgetNotice(masterPlane.data)));
    if (reasons.includes('RUNTIME_INCOMPATIBLE')) card.append(makeEl('p','agy-ms-summary',
      tr('制作进程未能完成工具调用。请检查主控与制作模型的工具、看图能力和访问参考图的权限。修复后可恢复该任务。','The worker could not complete a tool call. Check model tools, vision and reference access, then resume.')));
    const cols = makeEl('div', 'agy-ms-status-cols');
    for (const [title, list, cls] of [
      [tr('✓ 已成功', '✓ Succeeded'), ev.succeeded || [], 'ok'],
      [tr('✖ 失败/缺审', '✖ Failed'), failed, 'err'],
      [tr('⏸ 未启动', '⏸ Unstarted'), ev.unstarted || [], 'muted'],
      [tr('♻ 可复用', '♻ Reusable'), ev.reusable || [], 'accent'],
    ]) {
      const box = makeEl('div', `agy-ms-col ${cls}`);
      box.append(makeEl('strong', '', `${title} (${list.length})`), makeEl('div', '', list.length ? list.join(', ') : '—'));
      cols.append(box);
    }
    card.append(cols);

    for (const cmp of ev.comparisons || []) {
      const row = makeEl('div', 'agy-ms-compare-box');
      const rHead = makeEl('div', 'agy-ms-compare-head');
      const auditOnlyGap = (cmp.reasons || []).includes('AUDIT_MISSING');
      rHead.append(
        makeEl('strong', '', `${cmp.partId || tr('整模合体', 'Whole Join')} · ${localizeStage(cmp.stage)}`),
        makeEl(
          'span',
          `sys-tag ${auditOnlyGap ? ' accent' : 'warn'}`,
          auditOnlyGap ? tr('仅缺独立审计（无需重建网格）', 'Audit Missing Only') : (cmp.reasons || []).join(', ') || tr('待处置', 'Needs Action')
        )
      );
      row.append(rHead);
      const strip = makeEl('div', 'agy-ms-shots-grid');
      if (cmp.reference?.[0]) strip.append(createPreviewThumb(cmp.reference[0], tr('参考', 'Ref'), dec.decisionId, cmp.reference, 0));
      if (cmp.before?.[0]) strip.append(createPreviewThumb(cmp.before[0], tr('上版', 'Before'), dec.decisionId, cmp.before, 0));
      if (cmp.after?.[0]) strip.append(createPreviewThumb(cmp.after[0], tr('当前', 'After'), dec.decisionId, cmp.after, 0));
      if (cmp.board) strip.append(createPreviewThumb(cmp.board, tr('对比板', 'Board'), dec.decisionId));
      if (strip.children.length) row.append(strip);
      for (const def of cmp.defects || []) row.append(makeEl('div', 'agy-ms-defect', `• ${def}`));
      card.append(row);
    }

    if (!readOnly && (!budgetBlocked || activeMasterGate())) {
      const hasAuditGap = (ev.comparisons || []).some(c => (c.reasons || []).includes('AUDIT_MISSING'));
      appendGateActions(card, dec, [
        ...(hasAuditGap
          ? [{
              label: tr('🔍 仅派发独立补审', '🔍 Run Audit Backfill Only'),
              variant: 'cyan',
              onClick: () => submitTrustedDecision({option: 'approve', scope: 'audit_only', decisionSnapshot: dec}),
            }]
          : []),
        {
          label: tr('🔧 仅针对故障闭包续跑/重建', '🔧 Rebuild Failed Closure Only'),
          variant: 'emerald',
          onClick: () => submitTrustedDecision({option: 'approve', decisionSnapshot: dec}),
        },
        {
          label: tr('✏️ 调整路线或简报', '✏️ Revise Route / Strategy'),
          variant: 'amber',
          onClick: () => submitTrustedDecision({option: 'revise', decisionSnapshot: dec}),
        },
      ]);
    }
    return card;
  }

  function renderStaleCard(dec, readOnly = false) {
    const ev = dec.evidence || {};
    const hardStop = Number(ev.stale) >= 4 || masterPlane.data?.state === 'PAUSED';
    const card = makeEl('section', `agy-ms-card stale ${readOnly ? 'readonly' : ''}`.trim());
    const head = makeEl('div', 'agy-ms-head');
    head.append(
      makeEl('strong', '', tr('🛑 进展停滞与改道建议卡 (STALE)', '🛑 Progress Stall & Reroute Card (STALE)')),
      makeEl('span', 'sys-tag warn', tr(`连续停滞 ${ev.stale ?? 2} 次`, `Stalled ×${ev.stale ?? 2}`))
    );
    card.append(head);

    if (ev.wholeViewStall) {
      card.append(makeEl('div', 'agy-ms-alert err', tr(
        '整机视图仍未通过，同一方向的同一问题已累计出现 3 次。自动重试已暂停。请核对视角和主要结构。',
        'This whole-model view still needs repair. Reviewers reported the same issue 3 times. Automatic retries paused. Check the camera and main structures.')));
    } else if (Array.isArray(ev.partViewStalls) && ev.partViewStalls.length) {
      const ids = ev.partViewStalls.map(partLabel).filter(Boolean);
      card.append(makeEl('div','agy-ms-alert err', [tr(
        '以下部件的视图仍未通过，同一方向的同一问题已累计出现 3 次。自动返修已暂停。请核对轮廓、比例和装配接口。',
        'The same issue was reported 3 times in a view that still needs repair. Automatic repairs paused for the following parts. Check their silhouettes, proportions and attachment points.'
      ), ...ids].join(' · ')));
    } else if (hardStop && masterPlane.data?.decision?.decisionId === dec.decisionId &&
        resumeGate()?.independentPartsOnly) {
      card.append(makeEl('div', 'agy-ms-alert', tr(
        '该部件已暂停，其他不依赖它的部件可以继续制作。',
        'This part is on hold. Independent parts can continue.')));
    } else if (hardStop) {
      card.append(makeEl('div', 'agy-ms-alert err', tr('已达 4 次无有效进展上限并强制暂停，严禁原样重发。请选择改道、更换合格检查点或补充策略后显式恢复。', 'Forced pause after 4 stalled attempts. Identical retry is blocked; reroute, select another head, or revise strategy to resume.')));
    }

    if (Array.isArray(ev.tried) && ev.tried.length) {
      card.append(makeEl('div', 'agy-ms-sub', `${tr('已尝试策略', 'Tried strategies')}: ${ev.tried.join(' | ')}`));
    }

    for (const cmp of ev.comparisons || []) {
      const box = makeEl('div', 'agy-ms-compare-box');
      const dScore = cmp.scoreDelta != null ? `ΔScore ${cmp.scoreDelta >= 0 ? '+' : ''}${cmp.scoreDelta.toFixed(1)}` : '';
      const dMiss = cmp.missingDelta != null ? ` · ΔMissing ${cmp.missingDelta.toFixed(1)}` : '';
      box.append(makeEl('strong', '', `${cmp.partId || tr('整模', 'Root')} · ${localizeStage(cmp.stage)} ${dScore}${dMiss}`));
      const strip = makeEl('div', 'agy-ms-shots-grid');
      if (cmp.before?.[0]) strip.append(createPreviewThumb(cmp.before[0], tr('前版', 'Before'), dec.decisionId));
      if (cmp.after?.[0]) strip.append(createPreviewThumb(cmp.after[0], tr('当前', 'Current'), dec.decisionId));
      if (cmp.board) strip.append(createPreviewThumb(cmp.board, tr('对比图', 'Compare'), dec.decisionId));
      if (strip.children.length) box.append(strip);
      for (const def of cmp.defects || []) box.append(makeEl('div', 'agy-ms-defect', `• ${def}`));
      card.append(box);
    }

    if (!readOnly && !hardStop) {
      appendGateActions(card, dec, [
        {
          label: tr('✏️ 修订建模简报或改道', '✏️ Revise Strategy / Reroute'),
          variant: 'emerald',
          onClick: () => submitTrustedDecision({option: 'revise', decisionSnapshot: dec}),
        },
        {
          label: tr('⏸ 保持暂停', '⏸ Keep Paused'),
          onClick: () => submitTrustedDecision({option: 'reject', decisionSnapshot: dec}),
        },
      ]);
    }
    return card;
  }

  function renderTripoBlockedCard(dec, readOnly = false) {
    const ev = dec.evidence || {};
    const unknownOutcome = ev.receipt === 'unknown' || ev.receipt === 'pending';
    const card = makeEl('section', `agy-ms-card tripo ${readOnly ? 'readonly' : ''}`.trim());
    const head = makeEl('div', 'agy-ms-head');
    head.append(
      makeEl('strong', '', tr('☁️ Tripo 远端协同与对账卡 (TRIPO_BLOCKED)', '☁️ Tripo Status & Reconciliation (TRIPO_BLOCKED)')),
      makeEl('span', 'sys-tag warn', `${ev.partId || ''} · ${ev.step || ''}`)
    );
    card.append(head);

    const kv = makeEl('div', 'agy-ms-kv-row');
    kv.append(
      makeEl('span', 'agy-ms-kv', `${tr('阶段', 'Stage')}: ${localizeStage(ev.stage)}`),
      makeEl('span', 'agy-ms-kv', `${tr('登录态', 'Login')}: ${ev.login || 'unknown'}`),
      makeEl('span', 'agy-ms-kv', `${tr('远端回执', 'Receipt')}: ${ev.receipt || 'unknown'}`),
      makeEl('span', 'agy-ms-kv', `${tr('远端单号', 'Op ID')}: ${ev.createdOpId || '—'}`),
      makeEl('span', 'agy-ms-kv', `${tr('模型 ID', 'Model ID')}: ${ev.modelId || '—'}`),
      makeEl('span', `agy-ms-kv ${ev.mayCharge ? 'warn' : ''}`, ev.mayCharge ? tr('⚠ 可能产生扣费，禁止盲目重点', '⚠ May incur charge; duplicate submit blocked') : tr('未扣费', 'No charge sent'))
    );
    card.append(kv);

    if (ev.login === 'required') {
      const loginRow = makeEl('div', 'agy-ms-actions');
      loginRow.append(renderTripoShortcutButton());
      card.append(loginRow);
    }

    if (!readOnly) {
      appendGateActions(card, dec, [
        {
          label: tr('🔍 已登录 · 复检并对账', '🔍 Signed In · Recheck & Reconcile'),
          variant: 'cyan',
          requiresGate: false,
          onClick: () => void refreshMasterStatus({resetCursor: false}),
        },
        ...(unknownOutcome ? [{
          label: tr('🔒 远端状态未决（禁止重提）', '🔒 Outcome Unknown (Submit Locked)'),
          disabled: true,
        }] : []),
        ...(ev.stage === 'tripo_retexture'
          ? [{
              label: tr('🎨 改道本地 Blender 上色', '🎨 Switch to Local Blender Coloring'),
              variant: 'amber',
              disabled: unknownOutcome,
              onClick: () => submitTrustedDecision({option: 'revise', decisionSnapshot: dec}),
            }]
          : []),
      ]);
    }
    return card;
  }

  function renderDeliveryReadyCard(dec, readOnly = false) {
    const ev = dec.evidence || {};
    const phase = ev.phase || 'publish';
    const card = makeEl('section', `agy-ms-card delivery ${readOnly ? 'readonly' : ''}`.trim());
    const phaseTitle = phase === 'join'
      ? tr('🧩 整模合体屏障确认卡 (DELIVERY_READY · join)', '🧩 Assembly Barrier Card (DELIVERY_READY · join)')
      : phase === 'final'
        ? tr('✨ 最终成品生成确认卡 (DELIVERY_READY · final)', '✨ Final Deliverable Card (DELIVERY_READY · final)')
        : tr('🏆 交付验收与入库发布卡 (DELIVERY_READY · publish)', '🏆 Delivery Verification & Publish (DELIVERY_READY · publish)');
    const head = makeEl('div', 'agy-ms-head');
    head.append(makeEl('strong', '', phaseTitle), makeEl('span', 'sys-tag ok', `${ev.scope || 'whole'} · ${localizeStage(ev.target)}`));
    card.append(head);

    const kv = makeEl('div', 'agy-ms-kv-row');
    if (ev.faces != null) kv.append(makeEl('span', 'agy-ms-kv', `${tr('总面数', 'Faces')}: ${ev.faces}`));
    if (ev.quadRatio != null) kv.append(makeEl('span', 'agy-ms-kv', `${tr('四边面占比', 'Quad Ratio')}: ${(ev.quadRatio * 100).toFixed(1)}%`));
    if (ev.source?.id) kv.append(makeEl('span', 'agy-ms-kv', `${tr('来源检查点', 'Source')}: ${ev.source.id.slice(0, 8)} (${localizeStage(ev.source.stage)})`));
    if (ev.candidate?.id) kv.append(makeEl('span', 'agy-ms-kv', `${tr('待发布候选', 'Candidate')}: ${ev.candidate.id.slice(0, 8)}`));
    if (kv.children.length) card.append(kv);

    if (Array.isArray(ev.renders) && ev.renders.length) {
      const strip = makeEl('div', 'agy-ms-shots-grid');
      ev.renders.forEach((shot, idx) => {
        strip.append(createPreviewThumb(shot, shot.role, dec.decisionId, ev.renders, idx));
      });
      card.append(strip);
    }

    if (Array.isArray(ev.components) && ev.components.length) {
      const compList = makeEl('div', 'agy-ms-comp-list');
      for (const c of ev.components) {
        const qTxt = c.quadRatio != null ? ` · Quad ${(c.quadRatio * 100).toFixed(0)}%` : '';
        compList.append(
          makeEl(
            'div',
            'agy-ms-comp-item',
            `• ${c.name || c.partId} (${localizeStage(c.source)}) — ${c.faces ?? 0} faces${qTxt}${c.mirrorOf ? ` [↔ ${c.mirrorOf}]` : ''}`
          )
        );
      }
      card.append(compList);
    }

    if (Array.isArray(ev.checks) && ev.checks.length) {
      const chkBox = makeEl('div', 'agy-ms-checks');
      for (const chk of ev.checks) {
        chkBox.append(
          makeEl(
            'div',
            `agy-ms-check ${chk.passed ? 'ok' : 'err'}`,
            `${chk.passed ? '✓' : '✖'} ${chk.name}${chk.code ? ` (${chk.code})` : ''}`
          )
        );
      }
      card.append(chkBox);
    }

    if (!readOnly) {
      const allChecksPass = (ev.checks || []).every(c => c.passed !== false) && !(ev.pending || []).length;
      const confirmLbl = phase === 'join'
        ? tr('✓ 确认组件变换并执行合体', '✓ Confirm Transforms & Assemble')
        : phase === 'final'
          ? tr('✓ 确认生成最终成品', '✓ Confirm Final Generation')
          : tr('🏆 确认验收并正式入库 (.mgem)', '🏆 Verify & Publish to Project');
      appendGateActions(card, dec, [
        {
          label: confirmLbl,
          variant: 'emerald',
          disabled: phase === 'publish' && !allChecksPass,
          onClick: () => submitTrustedDecision({option: 'approve', decisionSnapshot: dec}),
        },
        {
          label: tr('📦 快照导出 (FBX + GLB)', '📦 Snapshot Export (FBX + GLB)'),
          requiresGate: false,
          onClick: async () => {
            try {
              const out = await invokeMasterAction('export', {mode: 'top_n', count: 8, formats: ['fbx', 'glb']});
              hooks.toast?.(tr(`✓ 快照导出已受理 (${out?.data?.exportId?.slice(0, 8) || 'export'})`, `✓ Snapshot export queued`));
            } catch (err) {
              hooks.toast?.(err?.message || String(err));
            }
          },
        },
      ]);
    }
    return card;
  }

  function renderDecisionCard(dec, readOnly = false) {
    if (!dec?.kind) return null;
    switch (dec.kind) {
      case 'BOM_READY': return renderBomReadyCard(dec, readOnly);
      case 'WHOLE_VIEWS_READY': return renderWholeViewsCard(dec, readOnly);
      case 'STAGE_READY': return renderStageReadyCard(dec, readOnly);
      case 'BATCH_EXCEPTION': return renderBatchExceptionCard(dec, readOnly);
      case 'STALE': return renderStaleCard(dec, readOnly);
      case 'TRIPO_BLOCKED': return renderTripoBlockedCard(dec, readOnly);
      case 'DELIVERY_READY': return renderDeliveryReadyCard(dec, readOnly);
      default: return null;
    }
  }

  function renderMilestonePanel() {
    const activeDec = masterPlane.milestone;
    const stall = currentDraftStall(masterPlane.data);
    const completed = masterPlane.data?.state === 'COMPLETED';
    const hasArchived = masterPlane.archivedCards.length > 0;
    const imageFee = masterPlane.data?.userGate?.kind==='fee' && masterPlane.data.userGate.forImages;
    const standaloneGate = (!activeDec || imageFee) && masterPlane.data?.state === 'WAITING_USER' && masterPlane.data.userGate;
    const resumeGateOnly = resumeGate();
    const budgetBlocked = hasBudgetBlock(masterPlane.data) || activeDec?.reasons?.includes('BUDGET_EXHAUSTED');
    // A repair can exhaust the stage after the previous decision has already
    // been resolved. Show the reason even when there is no action to submit.
    const budgetOnly = !resumeGateOnly && budgetBlocked && activeDec?.kind !== 'BATCH_EXCEPTION' &&
      ['PAUSED', 'DECISION'].includes(masterPlane.data?.state);

    if (!activeDec && !completed && !hasArchived && !standaloneGate && !resumeGateOnly && !budgetOnly && !stall) {
      milestoneHost.hidden = true;
      milestoneHost.replaceChildren();
      return;
    }
    milestoneHost.hidden = false;
    milestoneHost.replaceChildren();

    if (hasArchived) {
      const histDetails = makeEl('details', 'agy-ms-history');
      histDetails.append(makeEl('summary', '', tr(`📜 已通过的里程碑记录 (${masterPlane.archivedCards.length})`, `📜 Passed Milestones (${masterPlane.archivedCards.length})`)));
      for (const oldDec of masterPlane.archivedCards) {
        const rendered = renderDecisionCard(oldDec, true);
        if (rendered) histDetails.append(rendered);
      }
      milestoneHost.append(histDetails);
    }

    if (standaloneGate) {
      const g = masterPlane.data.userGate;
      const fee = g.kind === 'fee';
      const gateCard = makeEl('section', 'agy-ms-card input-gate');
      gateCard.append(
        makeEl('div', 'agy-ms-head', fee ? tr('确认费用上限','Confirm spending limit') :
          tr('🖼 输入变更确认门禁', '🖼 Input Drift Confirmation')),
      );
      appendGateActions(gateCard, {decisionId: g.decisionId ?? null, evidenceDigest: g.evidenceDigest}, [
        {
          label: fee ? (masterPlane.data.budget?.imageApi ? tr('授权其他费用上限 ','Authorize non-image limit ') :
            tr('授权本次任务上限 ','Authorize task limit '))+formatUsdMicros(masterPlane.data.budget?.limit?.maxCostMicros) :
            tr('✓ 采纳新原画/比例并重新规划', '✓ Adopt New Input & Replan'),
          variant: 'emerald',
          onClick: () => submitTrustedDecision({option: 'approve', scope: g.kind}),
        },
      ]);
      milestoneHost.append(gateCard);
    }

    // A rejected draft has no checkpoint to compare. Explain the pause once
    // next to the resume action instead of also showing an empty exception.
    if (activeDec && !(stall && activeDec.kind === 'BATCH_EXCEPTION')) {
      const card = renderDecisionCard(activeDec, Boolean(resumeGateOnly || imageFee));
      if (card && resumeGateOnly?.legacyViewLimit === true && activeDec.kind === 'BATCH_EXCEPTION') {
        // Keep the resume action visible even in the compact drawer.
        const details = makeEl('details', 'agy-ms-history');
        details.append(makeEl('summary', '', tr('查看上次视图任务详情', 'View previous attempt details')), card);
        milestoneHost.append(details);
      } else if (card) milestoneHost.append(card);
    }

    if (resumeGateOnly || budgetOnly || stall) {
      const rg = resumeGateOnly;
      const legacyViewLimit = rg?.legacyViewLimit === true;
      const {taskId, revision} = masterPlane;
      const gateId = rg?.gateId;
      const resumeCard = makeEl('section', 'agy-ms-card stale');
      let actionHost = resumeCard;
      if (legacyViewLimit) {
        const b = currentStageBudget(masterPlane.data);
        const title = tr('视图返修可继续', 'View repairs can resume');
        actionHost = makeEl('div', 'agy-ms-head');
        actionHost.append(makeEl('strong', '', [title, b && localizeStage(b.stage), partLabel(b?.partId)].filter(Boolean).join(' · ')));
        resumeCard.append(
          actionHost,
          makeEl('div', 'agy-ms-summary', budgetNotice(masterPlane.data))
        );
      } else if (rg?.independentPartsOnly === true) {
        const held = heldPartLabels(masterPlane.data);
        resumeCard.append(
          makeEl('div', 'agy-ms-head', held.length ? tr('局部暂停 ', 'Parts on hold ') + held.join(' / ') :
            tr('部分视图已暂停', 'Some part views are on hold')),
          makeEl('div', 'agy-ms-summary', held.length ? tr(
            '继续制作其他独立部件。暂停部件的成果和审核记录会保留，依赖它们的步骤将等待返修。',
            'Continue independent parts. Held parts keep their results and reviews. Dependent steps wait for repairs.') : tr(
            '恢复后只制作不依赖这些视图的部件。已到上限的视图不会重画。',
            'Resume only parts that do not depend on the held views. Exhausted views will not be redrawn.'))
        );
      } else if (stall) {
        const view = viewLabel(stall.view);
        const frontCamera = stall.view === 'front' && stall.camera === true;
        const codes = Array.isArray(stall.issues) ? stall.issues : [];
        const issues = [...new Set(codes.filter(code => !frontCamera || code !== 'orientation').map(viewIssueLabel).filter(Boolean))];
        if (frontCamera) issues.unshift(tr('整体相机角度错误', 'Incorrect camera angle for the whole model'));
        resumeCard.append(
          makeEl('div', 'agy-ms-head', tr('⏸ 整机多视图已暂停自动重试', '⏸ Automatic retries paused for Whole Views')),
          makeEl('div', 'agy-ms-summary', tr(`${view}草稿仍未通过审核，同一问题已累计出现 ${stall.attempts} 次。`,
            `${view} drafts still need repair. The same issue was reported ${stall.attempts} times.`))
        );
        if (issues.length) resumeCard.append(makeEl('div', 'agy-ms-defect', [tr('最近一次审核', 'Latest review'), ...issues].join(' · ')));
        if (frontCamera) resumeCard.append(makeEl('div', 'agy-ms-summary', tr(
          '恢复后将用原画和本地正投影辅助图重画正视图。新图仍需审核，重试按原预算计费。',
          'Resuming redraws the front view using the original artwork and a locally generated orthographic guide. The new view still requires review. Retry costs count against the original budget.')));
      } else {
        resumeCard.append(
          makeEl('div', 'agy-ms-head', masterPlane.data.state === 'PAUSED' ? tr('⏸ 任务已暂停', '⏸ Task Paused') :
            tr('阶段尝试次数', 'Stage attempts')),
          makeEl('div', 'agy-ms-summary', budgetBlocked ? budgetNotice(masterPlane.data) :
            tr('当前任务处于暂停状态，可显式恢复执行或保持暂停。', 'The task is currently paused. Explicitly resume execution or keep paused.'))
        );
        const visibleReasons = visibleBudgetReasons(masterPlane.data, masterPlane.data.pendingReasons || []);
        if (visibleReasons.length) resumeCard.append(makeEl('div','agy-ms-defect',visibleReasons.join(' · ')));
      }
      if (rg && masterPlane.data.automaticProduction) appendResumeTokenCheck(resumeCard, rg);
      if (rg) appendGateActions(actionHost, {decisionId: rg.decisionId ?? null, evidenceDigest: rg.evidenceDigest}, [
        {
          label: legacyViewLimit ? tr('一键恢复', 'One-click resume') :
            rg.independentPartsOnly === true ? tr('继续其他部件', 'Continue other parts') :
            stall ? tr('🔄 恢复并重试', '🔄 Resume and retry') : tr('🔄 显式恢复执行', '🔄 Resume Execution'),
          variant: 'emerald',
          onClick: () => {
            // A status refresh can replace a pause card while a click is pending.
            if (masterPlane.taskId !== taskId || masterPlane.revision !== revision || resumeGate()?.gateId !== gateId) return;
            return submitTrustedDecision({option: 'resume', scope: 'resume'});
          },
        },
        {
          label: tr('⏸ 保持暂停', '⏸ Keep Paused'),
          onClick: () => hooks.toast?.(tr('⏸ 当前任务保持暂停状态', '⏸ Task remains paused')),
        },
      ]);
      milestoneHost.append(resumeCard);
    }

    if (completed) {
      const doneCard = makeEl('section', 'agy-ms-card completed');
      const head = makeEl('div', 'agy-ms-head');
      head.append(
        makeEl('strong', '', tr('✅ 本次主控任务已正式交付入库', '✅ Master Task Verified & Published')),
        makeEl('span', 'sys-tag ok', 'COMPLETED')
      );
      doneCard.append(head);
      const actions = makeEl('div', 'agy-ms-actions');
      const forkParts = (masterPlane.data?.heads || []).filter(h => h.partId && h.passed).map(h => h.partId);
      if (forkParts.length) {
        const sel = makeEl('select', 'ng-select agy-ms-route-sel');
        for (const pid of [...new Set(forkParts)]) {
          const o = makeEl('option', '', pid);
          o.value = pid;
          sel.append(o);
        }
        const forkBtn = makeEl('button', 'ng-btn cyan', tr('🔧 派生局部精修任务', '🔧 Fork Scoped Refinement'));
        forkBtn.onclick = async () => {
          if (!sel.value || !masterPlane.taskId) return;
          try {
            const res = await fetch('/api/master/event', {
              method: 'POST',
              headers: {'Content-Type': 'application/json'},
              body: JSON.stringify({
                type: 'TaskForked',
                parentTaskId: masterPlane.taskId,
                partIds: [sel.value],
                reason: followupInput.value.trim() || tr(`局部精修部件 ${sel.value}`, `Refine part ${sel.value}`),
              }),
            });
            const reply = await res.json().catch(() => ({}));
            if (!res.ok || reply?.ok === false) throw new Error(reply?.error?.message || reply?.error?.code || `HTTP ${res.status}`);
            hooks.toast?.(tr(`✓ 已派生局部精修子任务 (${String(reply.taskId || '').slice(0, 8)})`, '✓ Forked scoped refinement task'));
            await refreshMasterStatus({taskId: reply.taskId, resetCursor: true});
          } catch (err) {
            hooks.toast?.(err?.message || String(err));
          }
        };
        actions.append(sel, forkBtn);
      }
      const distillBtn = makeEl('button', 'ng-btn', tr('💡 提炼项目组经验建议', '💡 Propose Team Skill'));
      distillBtn.onclick = async () => {
        if (!masterPlane.taskId) return;
        try {
          const res = await fetch('/api/master/event', {
            method: 'POST',
            headers: {'Content-Type': 'application/json'},
            body: JSON.stringify({type: 'PostDeliveryRequested', taskId: masterPlane.taskId}),
          });
          const reply = await res.json().catch(() => ({}));
          if (!res.ok || reply?.ok === false) throw new Error(reply?.error?.message || reply?.error?.code || `HTTP ${res.status}`);
          hooks.toast?.(tr('✓ 已触发经验提炼', '✓ Triggered skill distillation'));
        } catch (err) {
          hooks.toast?.(err?.message || String(err));
        }
      };
      actions.append(distillBtn);
      doneCard.append(actions);
      milestoneHost.append(doneCard);
    }
  }

  function renderSkillProposalBar() {
    const visible = masterPlane.skillProposals.filter(p => !masterPlane.dismissedProposals.has(p.proposalId));
    if (!visible.length) {
      skillProposalHost.hidden = true;
      skillProposalHost.replaceChildren();
      return;
    }
    skillProposalHost.hidden = false;
    skillProposalHost.replaceChildren();
    const item = visible[visible.length - 1];
    const card = makeEl('div', 'agy-skill-suggest-card');
    card.append(
      makeEl('strong', '', tr('💡 经验建议卡片', '💡 Team Experience Suggestion')),
      makeEl('div', 'agy-ms-summary', item.summary || item.title || tr('刚才的修改有效解决了阶段问题，是否收入当前项目组经验候选？', 'Save this successful adjustment as a candidate rule for your project group?'))
    );
    const bar = makeEl('div', 'agy-ms-actions');
    const acceptBtn = makeEl('button', 'ng-btn emerald', tr('📥 收入本项目组（候选）', '📥 Save to Group Candidates'));
    acceptBtn.onclick = async () => {
      try {
        const res = await fetch('/api/project-skills', {
          method: 'POST',
          headers: {'Content-Type': 'application/json'},
          body: JSON.stringify({action: 'promote-candidate', proposalId: item.proposalId, taskId: masterPlane.taskId, title: item.title}),
        });
        const reply = await res.json().catch(() => ({}));
        if (!res.ok || reply?.ok === false) {
          throw new Error(reply?.error?.message || reply?.error?.code || `HTTP ${res.status}`);
        }
        masterPlane.dismissedProposals.add(item.proposalId);
        hooks.toast?.(tr('✓ 已收入项目组待审核候选区', '✓ Saved to project group candidates'));
        renderSkillProposalBar();
        window.dispatchEvent(new CustomEvent('morphogem-skills-changed'));
      } catch (err) {
        hooks.toast?.(err?.message || String(err));
      }
    };
    const editBtn = makeEl('button', 'ng-btn', tr('✏️ 编辑文案', '✏️ Edit'));
    editBtn.onclick = () => {
      window.dispatchEvent(new CustomEvent('morphogem-open-skill-manager', {detail: {proposalId: item.proposalId}}));
    };
    const ignoreBtn = makeEl('button', 'ng-btn', tr('忽略', 'Ignore'));
    ignoreBtn.onclick = () => {
      masterPlane.dismissedProposals.add(item.proposalId);
      renderSkillProposalBar();
    };
    bar.append(acceptBtn, editBtn, ignoreBtn);
    card.append(bar);
    skillProposalHost.append(card);
  }

  function renderMasterPlane() {
    renderTelemetryBar();
    renderInputsBar();
    renderMilestonePanel();
    renderSkillProposalBar();
  }

  function populateQuickModelSelect(selectEl, defaultText, curValue = '') {
    if (!selectEl) return;
    const rawModels = Array.isArray(agyStatus.models) ? agyStatus.models : [];
    const merged = [];
    const seen = new Set();
    const pushSlug = (slug, label = '') => {
      const s = String(slug || '').trim();
      if (!s || seen.has(s)) return;
      seen.add(s);
      merged.push({slug: s, label: label || s});
    };
    for (const m of rawModels) pushSlug(m?.slug, m?.label);
    pushSlug(agyStatus.model);
    pushSlug(agyStatus.masterModel);
    pushSlug(curValue);

    selectEl.replaceChildren();
    const defOpt = document.createElement('option');
    defOpt.value = '';
    defOpt.textContent = defaultText;
    selectEl.append(defOpt);
    for (const item of merged) {
      const opt = document.createElement('option');
      opt.value = item.slug;
      opt.textContent = item.label && item.label !== item.slug ? `${item.slug} — ${item.label}` : item.slug;
      selectEl.append(opt);
    }
    selectEl.value = String(curValue || '');
  }

  let activeCli = null, unified = false, cliRevision = 0;
  async function refreshAgentCli() {
    const revision = ++cliRevision;
    try {
      const res = await fetch('/api/ai-config', {
        method: 'POST',
        headers: {'Content-Type': 'application/json'},
        body: JSON.stringify({action: 'cli-list', summary: true}),
      });
      const data = await res.json();
      if (revision !== cliRevision) return;
      const resolve = role => {
        const item = data.clis?.find(c => c.id === (role?.id || data.activeCli));
        return item && {...item, model: role?.model || item.model};
      };
      unified = !!data.routes;
      activeCli = resolve(data.routes?.master);
    } catch {
      if (revision !== cliRevision) return;
      activeCli = null;
    }
    renderModelSelector(Boolean(sessionsState.running || sessionsState.masterRunning || sessionsState.workerRunning));
    renderStatusPill();
  }

  function renderModelSelector(anyBusy) {
    modelBar.hidden = unified || !agyStatus.installed;
    if (modelBar.hidden) return;
    const globalM = agyStatus.model || tr('CLI默认', 'CLI default');
    if (quickMasterLbl) quickMasterLbl.textContent = tr('🧠 模型', '🧠 Model');
    populateQuickModelSelect(
      quickMasterModelSelect,
      tr(`跟随全局 (${globalM})`, `Global (${globalM})`),
      agyStatus.masterModel || ''
    );
    quickMasterModelSelect.disabled = anyBusy;
  }

  function renderStatusPill() {
    if (masterPlane.runtimeSummary?.track === 'api' && masterPlane.runtimeSummary?.model) {
      statusPill.title = `API · ${masterPlane.runtimeSummary.model}`;
      statusPill.className = 'sys-tag ok';
      statusPill.textContent = `✓ API · ${masterPlane.runtimeSummary.model}`;
      return;
    }
    if (unified || activeCli) {
      const label = c => c ? `${c.label}${c.model ? ` · ${c.model}` : ''}` : 'CLI · API Keys';
      statusPill.title = label(activeCli);
      statusPill.className = activeCli?.detectedPath ? 'sys-tag ok' : 'sys-tag warn';
      statusPill.textContent = `${activeCli?.detectedPath ? '✓' : '⚠'} ${label(activeCli)}`;
      return;
    }
    statusPill.title = agyStatus.agyPath || agyStatus.configuredPath || tr('点击配置 agy CLI', 'Configure agy CLI');
    if (probeFailed) {
      statusPill.className = 'sys-tag warn';
      statusPill.textContent = tr('⚠ agy 检测失败', '⚠ agy Check failed');
    } else if (agyStatus.installed == null || (checking && !agyStatus.installed)) {
      statusPill.className = 'sys-tag';
      statusPill.textContent = tr('agy 检测中…', 'Checking agy…');
    } else if (!agyStatus.installed) {
      statusPill.className = 'sys-tag warn';
      statusPill.textContent = agyStatus.configuredPath ? tr('⚠ agy 路径无效', '⚠ Invalid agy path') : tr('⚠ 未检测到 agy', '⚠ agy Not found');
    } else if (!agyStatus.authenticated) {
      statusPill.className = 'sys-tag warn';
      statusPill.textContent = tr('🔑 待登录 agy', '🔑 Sign In agy');
    } else {
      statusPill.className = 'sys-tag ok';
      const effMaster = agyStatus.masterModel || agyStatus.model || '';
      statusPill.textContent = effMaster ? `✓ agy · ${effMaster}` : '✓ agy';
    }
  }

  function toolFailed(entry) {
    return entry.error || /^(ERROR|FAILED|FAILURE|ABORTED|CANCELLED)$/i.test(entry.state) ||
      /\[(?:ERROR|FAILED|FAILURE|ABORTED|CANCELLED)\]|\[DONE\] \((?![\d.]+s\))/.test(entry.text || '');
  }

  function toolGroup(entries, start) {
    const details = document.createElement('details');
    details.className = 'agy-tool-group';
    const first = entries[0];
    const key = JSON.stringify([sessionsState.projectId, 'master', start, first.stepIndex, first.toolName]);
    details.open = expandedTools.has(key);
    details.ontoggle = () => {
      if (!details.isConnected) return;
      if (details.open) expandedTools.add(key);
      else expandedTools.delete(key);
    };
    const summary = document.createElement('summary');
    summary.onclick = event => {
      event.preventDefault();
      details.open = !details.open;
      if (details.open) expandedTools.add(key);
      else expandedTools.delete(key);
    };
    const last = entries.at(-1);
    summary.textContent = tr(`执行记录 · ${entries.length} 条`, `Activity · ${entries.length} events`) + ` · ${last.text || last.toolName}`;
    details.append(summary);
    for (const item of entries) {
      const row = document.createElement('div');
      row.className = 'agy-tool-chip';
      row.textContent = `⚙ ${item.text || item.toolName || 'tool'}`;
      details.append(row);
    }
    return details;
  }

  function isTripoAuthPrompt(text) {
    return /TRIPO_AUTH_REQUIRED|TRIPO_UNAVAILABLE|Tripo.*登录|登录.*Tripo|Tripo.*sign\s*in/i.test(String(text || ''));
  }

  function renderCliProbeActionRow({canResume = false} = {}) {
    const row = makeEl('div', 'agy-ms-actions');
    row.style.marginTop = '6px';
    const probeBtn = document.createElement('button');
    probeBtn.type = 'button';
    probeBtn.className = 'ng-btn emerald';
    probeBtn.disabled = cliProbing;
    probeBtn.textContent = cliProbing
      ? tr('⏳ 正在实测四角色 MCP 与视觉…', '⏳ Probing 4-role MCP & vision…')
      : canResume
        ? tr('⚡ 一键实测 CLI 并继续', '⚡ Probe CLI & Continue')
        : tr('🔌 立即实测 CLI 握手与视觉', '🔌 Probe CLI MCP & Vision');
    probeBtn.onclick = () => void runInlineCliProbe({resumeAfter: canResume});
    const cfgBtn = document.createElement('button');
    cfgBtn.type = 'button';
    cfgBtn.className = 'ng-btn amber';
    cfgBtn.textContent = 'CLI · API Keys';
    cfgBtn.onclick = () => hooks.openAiConfig?.();
    row.append(probeBtn, cfgBtn);
    return row;
  }

  function renderTripoShortcutButton() {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'ng-btn amber';
    btn.style.marginTop = '6px';
    btn.textContent = tr('🔑 前往 Tripo 工作区登录', '🔑 Open Tripo Tab to Sign In');
    btn.onclick = () => {
      if (window.morphogemDesktop?.switchTab) {
        window.morphogemDesktop.switchTab('tripo');
      } else {
        hooks.toast?.(tr('请先打开桌面端「Tripo」标签页完成登录，或在建模配置里改选本地 Blender 上色。', 'Sign in on the Tripo workspace tab, or switch hard-surface coloring to local Blender in settings.'));
      }
    };
    return btn;
  }

  function renderActiveSession() {
    const s = sessionsState.master || emptySess();
    const planeRunning = masterPlane.data?.state === 'RUNNING' || masterPlane.data?.state === 'PAUSING';
    const anyRunning = Boolean(sessionsState.masterRunning || sessionsState.workerRunning || sessionsState.running || planeRunning);

    drawer.querySelector('#agyDrawerTitle').textContent = tr('🧠 建模主控', '🧠 Modeling Master');
    renderStatusPill();
    renderMasterPlane();

    const inactive = ['PAUSED','WAITING_USER','COMPLETED','FAILED','RECOVERING'].includes(masterPlane.data?.state);
    const showProgress = (anyRunning && !inactive) || reviewingFailure(masterPlane.data);
    runningBanner.hidden = !showProgress;
    if (showProgress) {
      const rTxt = sessionsState.round > 0
        ? tr(` · 推进中 (第 ${sessionsState.round} 步)`, ` · Step ${sessionsState.round}`)
        : '';
      runningBanner.textContent = masterPlane.data?.automaticProduction || masterPlane.data?.autoAdvance
        ? automaticBanner(masterPlane.data)
        : masterPlane.data?.state === 'PAUSING' ? localizeMasterState('PAUSING')
        : masterPlane.data?.modelingSettings?.deliveryMode==='assembled_clay'
          ? tr(`✨ 本地 Blender 白模制作中${rTxt}…`, `✨ Local Blender clay build in progress${rTxt}…`)
          : tr(`✨ 建模流程执行中${rTxt}…`, `✨ Modeling in progress${rTxt}…`);
    }

    stopBtn.textContent = tr('⏹ 停止', '⏹ Stop');
    resetBtn.textContent = tr('🔄 重置', '🔄 Reset');
    promptToggleBtn.textContent = showPromptPreview ? tr('📄 收起提示词', '📄 Hide Prompt') : tr('📄 提示词', '📄 Prompt');
    followupInput.placeholder = tr(
      '描述建模需求，主控会按工程配置执行…',
      'Describe what to build using the project settings…'
    );
    followupSendBtn.textContent = tr('发送', 'Send');

    if (masterPlane.taskId) {
      convBadge.textContent = `${tr('任务', 'Task')}:${masterPlane.taskId.slice(0, 8)} · r${masterPlane.revision}`;
      convBadge.title = `taskId: ${masterPlane.taskId} · seq: ${masterPlane.seq}`;
      convBadge.className = 'agy-conv-badge ready';
    } else if (s.conversationId) {
      convBadge.textContent = `${tr('会话', 'Chat')}:${s.conversationId.slice(0, 8)}`;
      convBadge.title = `conversation_id: ${s.conversationId}`;
      convBadge.className = 'agy-conv-badge ready';
    } else {
      convBadge.textContent = tr('新会话', 'New Chat');
      convBadge.title = '';
      convBadge.className = 'agy-conv-badge';
    }

    turnsBadge.hidden = !Number.isInteger(s.turnCount) || s.turnCount < 0;
    turnsBadge.textContent = turnsBadge.hidden ? '' : tr(`${s.turnCount} 轮`, `${s.turnCount} turn(s)`);
    const totalTok = s.usage?.total_tokens;
    tokensBadge.hidden = !Number.isInteger(totalTok) || totalTok <= 0;
    tokensBadge.textContent = tokensBadge.hidden ? '' : `${totalTok} tok`;

    const autoBtn=drawer.querySelector('#agyAutomaticBtn');
    autoBtn.textContent=tr('全自动建模','Automatic build');
    autoBtn.disabled=anyRunning;
    autoBtn.onclick=()=>hooks.openAutoProduction?.();
    stopBtn.hidden = !anyRunning;
    resetBtn.disabled = anyRunning;
    followupInput.disabled = false;
    followupSendBtn.disabled = anyRunning;
    renderModelSelector(anyRunning);

    promptPre.hidden = !showPromptPreview;
    promptPre.textContent = s.lastPrompt || tr('（尚无发送的指令记录）', '(No prompt dispatched yet)');

    const wasAtBottom = logView.scrollHeight - logView.scrollTop - logView.clientHeight < 48;
    logView.replaceChildren();
    const logs = Array.isArray(s.logs) ? s.logs : [];
    const lastResp = String(s.lastResponse || '').trim();
    const planeEvents = Array.isArray(masterPlane.data?.events) ? masterPlane.data.events : [];
    if (!logs.length && !lastResp && !planeEvents.length) {
      const empty = document.createElement('div');
      empty.className = 'agy-log-empty';
      empty.textContent = tr(
        '上传主图，描述制作要求。主控按「建模配置」拆件并推进制作，审核通过后保存成品。需要逐步把关时，在「CLI · API Keys」里开启「每阶段确认」。',
        'Upload a reference and describe your model. The Master follows project settings and saves the verified result. For step-by-step review, enable Confirm each stage in CLI · API Keys.'
      );
      logView.append(empty);
    } else {
      let renderedLastResp = false;
      for (let i = 0; i < logs.length; i++) {
        const entry = logs[i];
        if (entry.kind === 'user') {
          const u = document.createElement('div');
          u.className = 'agy-log-user';
          u.textContent = `🧑 ${entry.text || ''}`;
          logView.append(u);
        } else if (entry.kind === 'dispatch') {
          const note = document.createElement('div');
          note.className = 'agy-log-sys';
          const statusTxt = entry.status === 'completed' ? '✓' : entry.status === 'error' ? '✖' : '⏳';
          note.textContent = `${statusTxt} ${entry.taskBrief || entry.summary || entry.stage || ''}`.trim();
          logView.append(note);
        } else if (entry.kind === 'tool' && !toolFailed(entry)) {
          const start = i;
          while (logs[i + 1]?.kind === 'tool' && !toolFailed(logs[i + 1])) i++;
          logView.append(toolGroup(logs.slice(start, i + 1), start));
        } else if (entry.kind === 'error' || entry.kind === 'tool') {
          const box = document.createElement('div');
          box.className = 'agy-log-error';
          const msg = document.createElement('div');
          msg.textContent = `✖ ${entry.text || 'Error'}`;
          box.append(msg);
          if (/\bBUDGET_EXHAUSTED\b/i.test(entry.text || '') || entry.code === 'BUDGET_EXHAUSTED') {
            const current = i === logs.length - 1 && (!s.taskId || s.taskId === masterPlane.taskId);
            msg.textContent += ' · ' + budgetNotice(current ? masterPlane.data : null);
          } else if (isTripoAuthPrompt(entry.text)) {
            box.append(renderTripoShortcutButton());
          } else if (entry.kind === 'error' && isCliProbePrompt(entry.text)) {
            const isLatestLog = i === logs.length - 1;
            const liveResume = isLatestLog ? currentUnverifiedResumeTarget(s) : null;
            if (isLatestLog && (liveResume || masterPlane.runtimeSummary?.visionTested === false)) {
              box.append(renderCliProbeActionRow({canResume: Boolean(liveResume)}));
            }
          } else if (entry.kind === 'error' && (unified || agyStatus.installed === false || (agyStatus.installed && !agyStatus.authenticated))) {
            const cfgBtn = document.createElement('button');
            cfgBtn.type = 'button';
            cfgBtn.className = 'ng-btn amber';
            cfgBtn.style.marginTop = '6px';
            cfgBtn.textContent = 'CLI · API Keys';
            cfgBtn.onclick = () => hooks.openAiConfig?.();
            logView.append(box);
            box.append(cfgBtn);
            continue;
          }
          logView.append(box);
        } else if (entry.kind === 'system') {
          const note = document.createElement('div');
          note.className = 'agy-log-sys';
          note.textContent = entry.text || '';
          if (isTripoAuthPrompt(entry.text)) {
            note.append(document.createElement('br'), renderTripoShortcutButton());
          }
          logView.append(note);
        } else {
          const txt = String(entry.text || '').trim();
          if (lastResp && txt === lastResp) renderedLastResp = true;
          const block = document.createElement('div');
          block.className = 'agy-log-text';
          block.textContent = entry.text || '';
          logView.append(block);
        }
      }
      if (lastResp && !renderedLastResp) {
        const block = document.createElement('div');
        block.className = 'agy-log-text';
        block.textContent = lastResp;
        logView.append(block);
      }
      const rt = masterPlane.runtimeSummary || {};
      const cliUnverified = (s.goalStatus === 'runtime_incompatible' || s.traceStatus === 'runtime_incompatible' ||
        ((masterPlane.data?.track || rt.track) === 'cli' && rt.visionTested === false && rt.capabilityStatus && rt.capabilityStatus !== 'enabled'));
      const hasErrorRendered = logs.some(e => e.kind === 'error');
      if (!anyRunning && cliUnverified && !hasErrorRendered) {
        const box = document.createElement('div');
        box.className = 'agy-log-error';
        const msg = document.createElement('div');
        const untested = !rt.capabilityStatus || rt.capabilityStatus === 'untested';
        const reason = rt.reason || 'Unverified CLI role';
        msg.textContent = untested
          ? tr('⚠ 当前本机 CLI 尚未完成四角色私有 MCP 握手与看图体检，刚才的指令暂未启动执行。点击下方按钮一键完成实测后即可自动继续。', '⚠ Local CLI 4-role private MCP & vision probe has not run yet, so the request above is paused. Click below to probe and continue automatically.')
          : tr(`⚠ 当前 CLI 角色未通过体检（${reason}），请重新实测或在「CLI · API Keys」调整模型配置。`, `⚠ Local CLI role blocked (${reason}). Re-probe below or adjust settings in CLI · API Keys.`);
        box.append(msg, renderCliProbeActionRow({canResume: Boolean(currentUnverifiedResumeTarget(s))}));
        logView.append(box);
      }
      if (!logs.length && !lastResp && planeEvents.length) {
        for (const ev of planeEvents.slice(-24)) {
          logView.append(makeEl('div', 'agy-log-sys', localizeEntryType(ev)));
        }
      }
    }
    if (wasAtBottom) {
      logView.scrollTop = logView.scrollHeight;
    }
  }

  function renderAll() {
    renderStatusPill();
    renderActiveSession();
    const tbBtn = document.querySelector('#ngAgySessionsBtn');
    if (tbBtn) {
      tbBtn.classList.toggle('active', !drawer.hidden);
      tbBtn.classList.toggle('running', Boolean(sessionsState.masterRunning || sessionsState.workerRunning || sessionsState.running));
    }
  }

  async function refreshStatus(status = null) {
    const revision = ++probeRevision;
    checking = true;
    probeFailed = false;
    renderStatusPill();
    try {
      if (typeof status?.installed !== 'boolean') {
        const res = await fetch('/api/agy/status', {cache: 'no-store'});
        if (!res.ok) throw Error(`HTTP ${res.status}`);
        status = await res.json();
      }
      if (typeof status?.installed !== 'boolean' || status.ok === false) throw Error('Invalid agy status');
      if (revision !== probeRevision) return agyStatus;
      agyStatus = status;
    } catch {
      if (revision !== probeRevision) return agyStatus;
      probeFailed = true;
    }
    checking = false;
    renderStatusPill();
    if (!probeFailed) {
      renderModelSelector(Boolean(sessionsState.running || sessionsState.masterRunning || sessionsState.workerRunning));
      hooks.onAgyStatusChange?.(agyStatus);
    }
    return agyStatus;
  }

  function refreshIfNeeded() {
    if (!checking && (probeFailed || !agyStatus.installed || !agyStatus.authenticated)) void refreshStatus();
  }

  function applySnapshot(data) {
    if (!data || typeof data !== 'object') return;
    if (data.projectId !== sessionsState.projectId) {
      expandedTools.clear();
      masterPlane.taskId = null;
      masterPlane.data = null;
      masterPlane.milestone = null;
      masterPlane.lastCursorSeq = 0;
      masterPlane.archivedCards = [];
      masterPlane.draftBomOverrides.clear();
      void refreshMasterStatus({resetCursor: true});
    }
    sessionsState = {
      projectId: data.projectId,
      masterRunning: Boolean(data.masterRunning),
      workerRunning: Boolean(data.workerRunning),
      running: Boolean(data.running),
      round: data.goalRound || data.round || 0,
      maxRounds: data.maxGoalRounds || data.maxRounds || 0,
      master: data.master || sessionsState.master,
    };
  }

  async function refreshSessions({withMasterStatus = true, returnStatus = false} = {}) {
    let ok = false;
    try {
      const res = await fetch('/api/agy/sessions', {cache: 'no-store'});
      if (res.ok) {
        applySnapshot(await res.json());
        renderAll();
        ok = true;
      }
    } catch {
      // ignore offline
    }
    if (withMasterStatus) void refreshMasterStatus({resetCursor: false});
    return returnStatus ? [sessionsState, ok] : sessionsState;
  }

  function handleMasterSseFrame(data) {
    if (!data || !data.taskId) return;
    const taskChanged = masterPlane.taskId && masterPlane.taskId !== data.taskId;
    if (masterPlane.taskId === data.taskId && Number.isInteger(data.seq) && data.seq <= masterPlane.lastCursorSeq) return;
    const gapDetected = Number.isInteger(data.seq) && data.seq > masterPlane.lastCursorSeq + 1;
    if (data.entry?.type === 'SkillProposed') {
      const pid = data.entry.proposalId || `prop-${data.seq}`;
      if (!masterPlane.skillProposals.some(p => p.proposalId === pid)) {
        masterPlane.skillProposals.push({
          proposalId: pid,
          title: data.entry.title || '',
          summary: data.entry.summary || '',
        });
      }
    }
    if (!masterPlane.taskId || taskChanged || gapDetected || data.hasDecision || data.hasGate ||
        ['DECISION', 'WAITING_USER', 'PAUSED', 'COMPLETED', 'FAILED', 'RECOVERING'].includes(data.state)) {
      if (['PAUSED','WAITING_USER','COMPLETED','FAILED','RECOVERING'].includes(data.state))
        void refreshSessions({withMasterStatus:false});
      void refreshMasterStatus({taskId: data.taskId, resetCursor: Boolean(taskChanged || !masterPlane.taskId)});
      return;
    }
    if (Number.isInteger(data.seq)) {
      masterPlane.seq = data.seq;
      masterPlane.lastCursorSeq = data.seq;
    }
    if (Number.isInteger(data.revision)) masterPlane.revision = data.revision;
    if (masterPlane.data && data.state) masterPlane.data.state = data.state;
    if (masterPlane.data && data.entry) {
      masterPlane.data.events = [...(masterPlane.data.events || []).slice(-63), data.entry];
      if (['JobReserved', 'EffectIntent', 'EffectSettled', 'JobSettled', 'BudgetExhausted'].includes(data.entry.type)) {
        queueProgressRefresh(data.seq);
      }
    }
    renderActiveSession();
  }

  function connectSse() {
    if (typeof EventSource === 'undefined' || eventSrc) return;
    try {
      eventSrc = new EventSource('/api/agy/events');
      eventSrc.onmessage = ev => {
        try {
          const data = JSON.parse(ev.data);
          if (data.event === 'master-event') {
            handleMasterSseFrame(data);
            hooks.refreshAgentFlow?.();
            return;
          }
          if (data.event === 'init') {
            applySnapshot(data);
            renderAll();
            return;
          }
          if (data.event === 'session-reset') {
            expandedTools.clear();
            if ((data.stage === 'all' || data.stage === 'master') && (data.master || data.session)) {
              sessionsState.master = data.master || data.session || emptySess();
            }
            renderAll();
            return;
          }
          if (data.event === 'session-state' && data.stage === 'master' && data.session) {
            if (data.session.status === 'error') cancelProgressRefresh();
            sessionsState.master = data.session;
            sessionsState.masterRunning = data.session.status === 'running';
            sessionsState.running = Boolean(sessionsState.masterRunning || sessionsState.workerRunning);
            renderAll();
            return;
          }
          if (data.event === 'text-delta' && data.stage === 'master') {
            const s = sessionsState.master;
            if (s) {
              const logs = s.logs || (s.logs = []);
              const last = logs[logs.length - 1];
              if (last && last.kind === 'text' && last.stepIndex === data.stepIndex) {
                last.text = `${last.text || ''}${data.text || ''}`;
              } else {
                logs.push({kind: 'text', stepIndex: data.stepIndex, text: data.text || ''});
              }
              renderActiveSession();
            }
            return;
          }
          if (data.event === 'tool-step' && data.stage === 'master') {
            const s = sessionsState.master;
            if (s) {
              const logs = s.logs || (s.logs = []);
              const dur = data.durationSec != null ? ` (${Number(data.durationSec).toFixed(2)}s)` : '';
              const err = data.error ? ` (${data.error})` : '';
              logs.push({
                kind: 'tool',
                stepIndex: data.stepIndex,
                toolName: data.toolName,
                state: data.state,
                error: data.error,
                text: `${data.toolName} [${data.state}]${dur}${err}`,
              });
              renderActiveSession();
            }
            return;
          }
          if (data.event === 'goal-round') {
            sessionsState.round = data.round || 0;
            sessionsState.maxRounds = data.maxGoalRounds || 0;
            hooks.refreshAgentFlow?.();
            renderAll();
            return;
          }
          if ((data.event === 'run-complete' || data.event === 'run-error') && data.stage === 'master' && data.session) {
            sessionsState.master = data.session;
            sessionsState.masterRunning = false;
            sessionsState.running = Boolean(sessionsState.workerRunning);
            void refreshMasterStatus({resetCursor: false});
            hooks.refreshAgentFlow?.();
            renderAll();
          }
        } catch {
          // ignore malformed SSE
        }
      };
      eventSrc.onerror = () => {
        // Gap-check via afterSeq cursor on transient SSE reconnects
        if (masterPlane.taskId) void refreshMasterStatus({resetCursor: false});
      };
    } catch {
      eventSrc = null;
    }
  }

  window.addEventListener('beforeunload', () => {
    cancelProgressRefresh();
    try { eventSrc?.close(); } catch {}
    eventSrc = null;
  });

  drawer.querySelector('#agyDrawerCloseBtn').onclick = () => {
    drawer.hidden = true;
    renderAll();
  };

  quickMasterModelSelect.onchange = async () => {
    const val = quickMasterModelSelect.value;
    try {
      const res = await fetch('/api/system/settings', {
        method: 'POST',
        headers: {'Content-Type': 'application/json'},
        body: JSON.stringify({agyMasterModel: val}),
      });
      if (!res.ok) throw Error(`HTTP ${res.status}`);
      await refreshStatus();
      renderAll();
      if (!probeFailed) window.dispatchEvent(new CustomEvent('morphogem-agy-settings-changed', {detail: {status: agyStatus}}));
      hooks.toast?.(val ? tr(`🧠 模型已切换为 ${val}`, `🧠 Model: ${val}`) : tr('🧠 模型已恢复跟随全局默认', '🧠 Model: global default'));
    } catch (err) {
      hooks.toast?.(err?.message || String(err));
    }
  };

  statusPill.onclick = () => hooks.openAiConfig?.();
  drawer.querySelector('#agentCliSettings').onclick = () => hooks.openAiConfig?.();
  window.addEventListener('morphogem-ai-config-changed', () => {
    void refreshAgentCli();
    void refreshMasterStatus({resetCursor: false});
  });

  stopBtn.onclick = async () => {
    if (stopBtn.hidden) return;
    if (masterPlane.taskId) {
      void invokeMasterAction('pause', {mode: 'cancel', reason: 'Emergency UI stop'}, {emergency: true}).catch(() => {});
    }
    await hooks.stopAgyRun?.();
    void refreshMasterStatus({resetCursor: false});
  };
  resetBtn.onclick = async () => {
    if (resetBtn.disabled) return;
    try {
      const res = await fetch('/api/agy/reset-session', {
        method: 'POST',
        headers: {'Content-Type': 'application/json'},
        body: JSON.stringify({stage: 'master'}),
      });
      if (res.ok) {
        applySnapshot(await res.json());
        renderAll();
        hooks.toast?.(tr('✓ 已重置会话上下文', '✓ Reset chat session'));
      }
    } catch (err) {
      hooks.toast?.(err?.message || String(err));
    }
  };
  promptToggleBtn.onclick = () => {
    showPromptPreview = !showPromptPreview;
    renderActiveSession();
  };
  followupForm.onsubmit = async ev => {
    ev.preventDefault();
    if (followupSendBtn.disabled) return;
    const msg = followupInput.value.trim();
    if (!msg) return;
    if (masterPlane.data?.state==='PAUSED') {
      hooks.toast?.(hasBudgetBlock(masterPlane.data) && !resumeGate() ? budgetNotice(masterPlane.data) :
        tr('任务已暂停，输入已保留。请先恢复任务，或用「全自动建模」另开任务。',
        'Task paused. Your draft is saved here. Resume the task or start another Automatic build.'));
      return;
    }
    followupInput.value = '';
    if (masterPlane.taskId && masterPlane.data?.state === 'WAITING_USER' && hooks.sendMasterUserMessage) {
      await hooks.sendMasterUserMessage(msg);
    } else {
      await hooks.runAgyMaster?.({userMessage: msg, blenderAgent: true});
    }
    void refreshMasterStatus({resetCursor: false});
  };

  onLocaleChange(() => renderAll());
  void refreshAgentCli();
  void refreshStatus();
  void refreshSessions();
  connectSse();

  return {
    syncMasterMode: () => {},
    openBlenderAgent: () => {
      refreshIfNeeded();
      drawer.hidden = false;
      void refreshAgentCli();
      void refreshMasterStatus({resetCursor: false});
      renderAll();
    },
    openDrawer: () => {
      refreshIfNeeded();
      drawer.hidden = false;
      void refreshMasterStatus({resetCursor: false});
      renderAll();
    },
    closeDrawer: () => {
      drawer.hidden = true;
      renderAll();
    },
    toggleDrawer: () => {
      drawer.hidden = !drawer.hidden;
      if (!drawer.hidden) {
        refreshIfNeeded();
        void refreshMasterStatus({resetCursor: false});
      }
      renderAll();
    },
    setActiveStage: () => {},
    getGoalOptions: () => ({goalMode: true, maxGoalRounds: 12, freshWorkers: true}),
    refreshSessions,
    refreshStatus,
    refreshMasterStatus,
    getMasterPlaneState: () => masterPlane,
    getSessionsState: () => sessionsState,
    getAgyStatus: () => agyStatus,
    isOpen: () => !drawer.hidden,
  };
}
