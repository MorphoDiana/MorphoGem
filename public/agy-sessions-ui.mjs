// MorphoGem In-App Master Orchestrator + Dispatched Worker Inspector Console UI
import {tr, getLocale, onLocaleChange} from './i18n.mjs';
import {AGY_MASTER_SESSION_META, AGY_SESSION_STAGES, AGY_STAGE_IDS} from './node-graph.mjs';

const ALL_TAB_IDS = ['master', ...AGY_STAGE_IDS];

export function initAgySessionsUI(hooks = {}) {
  const host = document.querySelector('#nodeGraphWorkspace') || document.body;

  const drawer = document.createElement('aside');
  drawer.id = 'agySessionsDrawer';
  drawer.className = 'agy-sessions-drawer';
  drawer.hidden = true;
  drawer.setAttribute('aria-label', 'agy CLI Master & Worker Console');
  drawer.innerHTML = `
    <div class="agy-drawer-head">
      <div class="agy-drawer-title-row">
        <strong id="agyDrawerTitle">🧠 MorphoGem AI 主控台</strong>
        <button type="button" id="agyDrawerStatusPill" class="sys-tag warn" title="点击配置 agy CLI 路径、模型与登录状态">检测中…</button>
      </div>
      <button type="button" id="agyDrawerCloseBtn" class="agy-icon-btn" title="收起控制台">×</button>
    </div>

    <div class="agy-stage-tabs" id="agyStageTabs" role="tablist"></div>

    <div id="agyModeBar" class="agy-goal-bar">
      <label class="agy-goal-toggle">
        <span id="agyModeLabel"></span>
        <select id="agyMasterMode" class="agy-goal-select" aria-describedby="agyAgentHint">
          <option id="agyNodeModeOption" value="nodes" selected></option>
          <option value="blender">Blender Agent</option>
        </select>
      </label>
      <button type="button" id="agentCliSettings" class="ng-btn cyan" hidden>CLI · API Keys</button>
      <span id="agyAgentHint" hidden></span>
    </div>

    <div id="agyGoalControlBar" class="agy-goal-bar">
      <label class="agy-goal-toggle" title="启用后，主控会话将围绕设定阈值持续闭环推进直至磁盘工程达标">
        <input type="checkbox" id="agyGoalModeToggle" checked>
        <span id="agyGoalModeLabel">🎯 Goal 自动闭环</span>
      </label>
      <label class="agy-goal-rounds-wrap" title="Goal 模式单次触发最多推进轮次">
        <select id="agyGoalMaxRoundsSelect" class="agy-goal-select" aria-label="Goal Max Rounds">
          <option value="4">4 轮</option>
          <option value="8" selected>8 轮</option>
          <option value="12">12 轮</option>
          <option value="20">20 轮</option>
        </select>
      </label>
      <label id="agyFreshWorkersControl" class="agy-goal-toggle" title="每次派发建模、上色或打分均新建纯净独立会话，不受老会话上下文污染">
        <input type="checkbox" id="agyFreshWorkersToggle" checked>
        <span id="agyFreshWorkersLabel">🧹 建模/打分每次新会话</span>
      </label>
    </div>

    <div id="agyGoalBanner" class="agy-goal-banner" hidden></div>

    <div id="agyModelBar" class="agy-model-bar">
      <div id="agyMasterModelControls" class="agy-model-row">
        <label class="agy-model-chip" title="设置主控会话（Master）专用模型，不设则跟随全局默认">
          <span id="agyQuickMasterLbl">🧠 主模型</span>
          <select id="agyQuickMasterModelSelect" class="agy-model-select"></select>
        </label>
        <label id="agyWorkerModelControl" class="agy-model-chip" title="设置所有派发子会话（Worker）默认模型，不设则跟随全局默认">
          <span id="agyQuickWorkerLbl">⚙️ 子模型</span>
          <select id="agyQuickWorkerModelSelect" class="agy-model-select"></select>
        </label>
      </div>
      <div id="agyStageModelControls" class="agy-model-row" hidden>
        <label class="agy-model-chip" style="flex:1" title="仅为当前专职子会话单独覆盖模型，留空则跟随子会话默认模型">
          <span id="agyQuickStageLbl">🤖 本子会话模型</span>
          <select id="agyQuickStageModelSelect" class="agy-model-select" style="flex:1"></select>
        </label>
      </div>
    </div>

    <div id="agyWorkerBackBar" class="agy-worker-back-bar" hidden>
      <span id="agyWorkerBackLabel">正在查看派发子会话执行日志</span>
      <button type="button" id="agyBackToMasterBtn" class="ng-btn">← 返回主控会话</button>
    </div>

    <div class="agy-meta-bar">
      <div class="agy-meta-badges">
        <span id="agyConvBadge" class="agy-conv-badge" title="">新主会话</span>
        <span id="agyTurnsBadge" class="agy-stat-badge" hidden></span>
        <span id="agyTokensBadge" class="agy-stat-badge" hidden></span>
      </div>
      <div class="agy-meta-actions">
        <button type="button" id="agyDrawerRunStageBtn" class="ng-btn primary">✨ 智能推进</button>
        <button type="button" id="agyDrawerStopBtn" class="ng-btn danger" hidden>⏹ 停止</button>
        <button type="button" id="agyDrawerResetBtn" class="ng-btn" title="重置当前选中会话上下文">🔄 重置</button>
        <button type="button" id="agyDrawerPromptToggleBtn" class="ng-btn" title="查看最近一次发送给 agy CLI 的完整指令">📄 提示词</button>
      </div>
    </div>

    <pre id="agyDrawerPromptPre" class="agy-prompt-pre" hidden></pre>

    <div id="agyLogViewport" class="agy-log-view"></div>

    <div id="agyQuickDispatchBar" class="agy-quick-chips"></div>

    <form id="agyFollowupForm" class="agy-followup-bar">
      <input
        type="text"
        id="agyFollowupInput"
        class="ng-input"
        autocomplete="off"
        placeholder="直接对主控会话下达需求（例如：先拆件规划 / 给武器上色并打分）…"
      >
      <button type="submit" id="agyFollowupSendBtn" class="ng-btn emerald">发送</button>
    </form>
  `;
  host.append(drawer);

  const tabsEl = drawer.querySelector('#agyStageTabs');
  const modeBar = drawer.querySelector('#agyModeBar');
  const masterMode = drawer.querySelector('#agyMasterMode');
  const agentHint = drawer.querySelector('#agyAgentHint');
  const isBlenderAgent = () => activeTab === 'master' && masterMode.value === 'blender';
  const goalControlBar = drawer.querySelector('#agyGoalControlBar');
  const goalModeToggle = drawer.querySelector('#agyGoalModeToggle');
  const goalModeLabel = drawer.querySelector('#agyGoalModeLabel');
  const goalMaxRoundsSelect = drawer.querySelector('#agyGoalMaxRoundsSelect');
  const freshWorkersToggle = drawer.querySelector('#agyFreshWorkersToggle');
  const freshWorkersLabel = drawer.querySelector('#agyFreshWorkersLabel');
  const goalBanner = drawer.querySelector('#agyGoalBanner');
  const masterModelControls = drawer.querySelector('#agyMasterModelControls');
  const stageModelControls = drawer.querySelector('#agyStageModelControls');
  const quickMasterLbl = drawer.querySelector('#agyQuickMasterLbl');
  const quickWorkerLbl = drawer.querySelector('#agyQuickWorkerLbl');
  const quickStageLbl = drawer.querySelector('#agyQuickStageLbl');
  const quickMasterModelSelect = drawer.querySelector('#agyQuickMasterModelSelect');
  const quickWorkerModelSelect = drawer.querySelector('#agyQuickWorkerModelSelect');
  const quickStageModelSelect = drawer.querySelector('#agyQuickStageModelSelect');
  const statusPill = drawer.querySelector('#agyDrawerStatusPill');
  const workerBackBar = drawer.querySelector('#agyWorkerBackBar');
  const workerBackLabel = drawer.querySelector('#agyWorkerBackLabel');
  const backToMasterBtn = drawer.querySelector('#agyBackToMasterBtn');
  const convBadge = drawer.querySelector('#agyConvBadge');
  const turnsBadge = drawer.querySelector('#agyTurnsBadge');
  const tokensBadge = drawer.querySelector('#agyTokensBadge');
  const runBtn = drawer.querySelector('#agyDrawerRunStageBtn');
  const stopBtn = drawer.querySelector('#agyDrawerStopBtn');
  const resetBtn = drawer.querySelector('#agyDrawerResetBtn');
  const promptToggleBtn = drawer.querySelector('#agyDrawerPromptToggleBtn');
  const promptPre = drawer.querySelector('#agyDrawerPromptPre');
  const logView = drawer.querySelector('#agyLogViewport');
  const quickBar = drawer.querySelector('#agyQuickDispatchBar');
  const followupForm = drawer.querySelector('#agyFollowupForm');
  const followupInput = drawer.querySelector('#agyFollowupInput');
  const followupSendBtn = drawer.querySelector('#agyFollowupSendBtn');

  let activeTab = 'master';
  let inspectedDispatchId = null;
  let agyStatus = {installed: null, authenticated: false, agyPath: '', version: '', model: ''};
  let probeRevision = 0;
  let probeFailed = false;
  let checking = false;
  const expandedTools = new Set();
  const emptySess = id => ({stage: id, conversationId: '', status: 'idle', turnCount: 0, logs: []});
  let sessionsState = {
    masterRunning: false,
    workerRunning: false,
    running: false,
    goalRunning: false,
    goalRound: 0,
    maxGoalRounds: 0,
    activeStage: null,
    activeDispatchId: null,
    master: emptySess('master'),
    sessions: Object.fromEntries(AGY_STAGE_IDS.map(id => [id, emptySess(id)])),
    dispatches: [],
  };
  let eventSrc = null;
  let showPromptPreview = false;

  function getGoalOptions() {
    return {
      goalMode: Boolean(goalModeToggle?.checked),
      maxGoalRounds: Number(goalMaxRoundsSelect?.value) || 8,
      freshWorkers: freshWorkersToggle ? Boolean(freshWorkersToggle.checked) : true,
    };
  }

  function stageLabel(def) {
    return getLocale() === 'en' ? def.en : def.zh;
  }

  function inspectingHistory() {
    return activeTab !== 'master' && inspectedDispatchId != null;
  }

  function currentSessionObj() {
    if (activeTab === 'master') return sessionsState.master || emptySess('master');
    if (inspectingHistory()) {
      // Missing, pending or pruned logs must never fall back to the live worker.
      const snap = sessionsState.dispatches.find(d => d?.id === inspectedDispatchId && d.stage === activeTab);
      return {
        stage: activeTab,
        conversationId: snap?.conversationId || '',
        turnCount: snap?.turnCount,
        usage: snap?.usage,
        lastPrompt: snap?.lastPrompt || '',
        logs: Array.isArray(snap?.logs) ? snap.logs : [],
      };
    }
    return sessionsState.sessions?.[activeTab] || emptySess(activeTab);
  }

  function renderTabs() {
    tabsEl.replaceChildren();

    // 1. Primary Master Orchestrator Tab
    const ms = sessionsState.master || emptySess('master');
    const masterBtn = document.createElement('button');
    masterBtn.type = 'button';
    masterBtn.role = 'tab';
    masterBtn.className = `agy-stage-tab agy-master-tab${activeTab === 'master' ? ' active' : ''}`;
    masterBtn.dataset.agyStage = 'master';
    masterBtn.setAttribute('aria-selected', activeTab === 'master' ? 'true' : 'false');

    const mLeft = document.createElement('span');
    mLeft.style.cssText = 'display:inline-flex;align-items:center;gap:6px';
    const mDot = document.createElement('span');
    mDot.className = `agy-dot ${sessionsState.masterRunning ? 'running' : (ms.status || 'idle')}`;
    const mLbl = document.createElement('span');
    mLbl.textContent = `${AGY_MASTER_SESSION_META.icon} ${stageLabel(AGY_MASTER_SESSION_META)}`;
    mLeft.append(mDot, mLbl);

    const mRight = document.createElement('span');
    mRight.className = 'agy-tab-turns';
    const dCount = Array.isArray(sessionsState.dispatches) ? sessionsState.dispatches.length : 0;
    mRight.textContent = sessionsState.workerRunning && sessionsState.activeStage
      ? tr(`派发中:${sessionsState.activeStage}`, `Busy:${sessionsState.activeStage}`)
      : dCount > 0
        ? tr(`已派发 ${dCount} 次`, `${dCount} dispatched`)
        : tr('总控入口', 'Main Chat');
    masterBtn.append(mLeft, mRight);
    masterBtn.onclick = () => {
      activeTab = 'master';
      inspectedDispatchId = null;
      renderAll();
    };
    tabsEl.append(masterBtn);

    // 2. 5 Dispatched Specialist Worker Inspector Tabs
    for (const def of AGY_SESSION_STAGES) {
      const s = sessionsState.sessions?.[def.id] || emptySess(def.id);
      const isBusy = Boolean(sessionsState.workerRunning && sessionsState.activeStage === def.id) || s.status === 'running';
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.role = 'tab';
      btn.className = `agy-stage-tab agy-worker-tab${activeTab === def.id ? ' active' : ''}`;
      btn.dataset.agyStage = def.id;
      btn.setAttribute('aria-selected', activeTab === def.id ? 'true' : 'false');
      btn.title = tr(
        `查看「${def.zh}」独立子会话执行日志（由主控会话按需派发）`,
        `Inspect isolated [${def.en}] worker dispatched by Master Studio`
      );

      const dot = document.createElement('span');
      dot.className = `agy-dot ${isBusy ? 'running' : (s.status || 'idle')}`;
      const lbl = document.createElement('span');
      lbl.textContent = `${def.icon} ${stageLabel(def)}`;
      btn.append(dot, lbl);

      if ((s.turnCount || 0) > 0) {
        const cnt = document.createElement('span');
        cnt.className = 'agy-tab-turns';
        cnt.textContent = `T${s.turnCount}`;
        btn.append(cnt);
      }

      btn.onclick = () => {
        activeTab = def.id;
        inspectedDispatchId = null;
        renderAll();
      };
      tabsEl.append(btn);
    }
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
    pushSlug(agyStatus.workerModel);
    for (const v of Object.values(agyStatus.stageModels || {})) pushSlug(v);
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

  function renderModelSelectors(anyBusy) {
    const isMaster = activeTab === 'master';
    masterModelControls.hidden = !isMaster || isBlenderAgent() || unified;
    stageModelControls.hidden = isMaster || inspectingHistory() || unified;
    const globalM = agyStatus.model || tr('CLI默认', 'CLI default');
    const workerDefault = agyStatus.workerModel || agyStatus.model || tr('CLI默认', 'CLI default');

    if (quickMasterLbl) quickMasterLbl.textContent = tr('🧠 主模型', '🧠 Master');
    if (quickWorkerLbl) quickWorkerLbl.textContent = tr('⚙️ 子模型', '⚙️ Worker');
    if (quickStageLbl) quickStageLbl.textContent = tr('🤖 本阶段模型', '🤖 Stage Model');

    populateQuickModelSelect(
      quickMasterModelSelect,
      tr(`跟随全局 (${globalM})`, `Global (${globalM})`),
      agyStatus.masterModel || ''
    );
    populateQuickModelSelect(
      quickWorkerModelSelect,
      tr(`跟随全局 (${globalM})`, `Global (${globalM})`),
      agyStatus.workerModel || ''
    );
    if (!isMaster) {
      populateQuickModelSelect(
        quickStageModelSelect,
        tr(`跟随子会话默认 (${workerDefault})`, `Worker (${workerDefault})`),
        agyStatus.stageModels?.[activeTab] || ''
      );
    }
    quickMasterModelSelect.disabled = anyBusy;
    quickWorkerModelSelect.disabled = anyBusy;
    quickStageModelSelect.disabled = anyBusy;
  }

  let activeCli = null, workerCli = null, unified = false, cliRevision = 0;
  async function refreshAgentCli() {
    const revision = ++cliRevision;
    try {
      const res = await fetch('/api/ai-config', {method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({action:'cli-list'})});
      const data = await res.json();
      if (revision !== cliRevision) return;
      const resolve = role => {
        const item = data.clis?.find(c=>c.id===(role?.id || data.activeCli));
        return item && {...item,model:role?.model || item.model};
      };
      unified = !!data.routes;
      activeCli = resolve(data.routes?.master);
      workerCli = data.routes?.worker ? resolve(data.routes.worker) : activeCli;
    } catch {
      if (revision !== cliRevision) return;
      activeCli = workerCli = null;
    }
    renderModelSelectors(inspectingHistory() || sessionsState.running || sessionsState.masterRunning || sessionsState.workerRunning);
    renderStatusPill();
  }
  function renderStatusPill() {
    if (isBlenderAgent() || unified) {
      const current = activeTab==='master' ? activeCli : workerCli;
      const label = c => c ? `${c.label}${c.model ? ` · ${c.model}` : ''}` : 'CLI · API Keys';
      statusPill.title = `${tr('主会话','Master')}: ${label(activeCli)}\n${tr('子会话','Worker')}: ${label(workerCli)}`;
      statusPill.className = current?.detectedPath ? 'sys-tag ok' : 'sys-tag warn';
      statusPill.textContent = `${current?.detectedPath ? '✓' : '⚠'} ${label(current)}`;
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
      const effWorker = agyStatus.workerModel || agyStatus.model || '';
      const mdlText = effMaster && effWorker && effMaster !== effWorker
        ? ` · 主:${effMaster} / 子:${effWorker}`
        : effMaster
          ? ` · ${effMaster}`
          : '';
      statusPill.textContent = `✓ agy${mdlText}`;
      statusPill.title = tr(
        `主控模型: ${effMaster || 'CLI默认'} | 子会话默认: ${effWorker || 'CLI默认'}（点击打开设置可按 5 个阶段分别指定）`,
        `Master: ${effMaster || 'CLI default'} | Worker: ${effWorker || 'CLI default'} (Click to configure)`
      );
    }
  }

  function renderQuickChips(anyBusy) {
    quickBar.hidden = activeTab !== 'master' || isBlenderAgent();
    quickBar.replaceChildren();
    if (quickBar.hidden) return;
    const presets = [
      {stage: null, zh: '✨ 智能推进', en: '✨ Next Step'},
      {stage: 'split', zh: '✂️ 拆分图', en: '✂️ Split'},
      {stage: 'views', zh: '📐 做视图', en: '📐 Views'},
      {stage: 'clay', zh: '🗿 做白模', en: '🗿 Clay'},
      {stage: 'uv_coloring', zh: '🎨 上色展UV', en: '🎨 UV & Color'},
      {stage: 'scoring', zh: '🎯 打分', en: '🎯 Score'},
    ];
    for (const item of presets) {
      const b = document.createElement('button');
      b.type = 'button';
      b.className = 'agy-quick-chip';
      b.disabled = anyBusy;
      b.textContent = getLocale() === 'en' ? item.en : item.zh;
      b.onclick = () => void hooks.runAgyMaster?.({intentStage: item.stage, ...getGoalOptions()});
      quickBar.append(b);
    }
  }

  function renderDispatchCard(entry) {
    const def = AGY_SESSION_STAGES.find(x => x.id === entry.stage) || {icon: '⚙️', zh: entry.stage, en: entry.stage};
    const st = entry.status || 'running';
    const card = document.createElement('div');
    card.className = `agy-dispatch-card ${st}`;

    const head = document.createElement('div');
    head.className = 'agy-dispatch-head';

    const title = document.createElement('span');
    title.className = 'agy-dispatch-title';
    const dot = document.createElement('span');
    dot.className = `agy-dot ${st}`;
    const txt = document.createElement('span');
    const statusText = st === 'running'
      ? tr('执行中…', 'Running...')
      : st === 'completed'
        ? tr('已完成', 'Done')
        : st === 'aborted'
          ? tr('已中止', 'Stopped')
          : tr('失败', 'Failed');
    txt.textContent = `${def.icon} ${tr('派发子会话', 'Dispatched')}: ${stageLabel(def)} · ${statusText}`;
    title.append(dot, txt);

    const inspectBtn = document.createElement('button');
    inspectBtn.type = 'button';
    inspectBtn.className = 'ng-btn';
    inspectBtn.style.cssText = 'padding:2px 7px;font-size:10.5px';
    inspectBtn.textContent = tr('🔍 本轮日志', '🔍 Worker Log');
    inspectBtn.disabled = !entry.dispatchId || !AGY_STAGE_IDS.includes(entry.stage);
    inspectBtn.onclick = () => {
      if (inspectBtn.disabled) return;
      activeTab = entry.stage;
      inspectedDispatchId = entry.dispatchId;
      renderAll();
    };
    head.append(title, inspectBtn);
    card.append(head);

    const badgesRow = document.createElement('div');
    badgesRow.className = 'agy-dispatch-badges';
    if (entry.goalRound) {
      const rPill = document.createElement('span');
      rPill.className = 'agy-pill-round';
      rPill.textContent = `Goal R${entry.goalRound}`;
      badgesRow.append(rPill);
    }
    if (entry.freshSession !== false) {
      const fPill = document.createElement('span');
      fPill.className = 'agy-pill-fresh';
      fPill.textContent = tr('🆕 新会话', '🆕 Fresh');
      badgesRow.append(fPill);
    }
    if (entry.model) {
      const mPill = document.createElement('span');
      mPill.className = 'agy-pill-model';
      mPill.textContent = `🤖 ${entry.model}`;
      badgesRow.append(mPill);
    }
    if (entry.durationMs != null) {
      const dPill = document.createElement('span');
      dPill.className = 'agy-pill-dur';
      dPill.textContent = `${(Number(entry.durationMs) / 1000).toFixed(1)}s`;
      badgesRow.append(dPill);
    }
    if (Array.isArray(entry.scoreResults) && entry.scoreResults.length) {
      for (const sr of entry.scoreResults) {
        const sPill = document.createElement('span');
        sPill.className = `agy-pill-score ${sr.passed ? 'pass' : 'fail'}`;
        const scVal = sr.score != null ? `${Number(sr.score).toFixed(1)}%` : '--';
        const thrVal = sr.target_score != null ? `>=${sr.target_score}%` : '';
        sPill.textContent = `🎯 ${scVal}${thrVal ? ` / ${thrVal}` : ''} ${sr.passed ? '✓' : '✗'}`;
        badgesRow.append(sPill);
      }
    }
    if (badgesRow.childElementCount > 0) {
      card.append(badgesRow);
    }

    if (entry.taskBrief) {
      const brief = document.createElement('div');
      brief.className = 'agy-dispatch-brief';
      brief.textContent = entry.taskBrief;
      card.append(brief);
    }
    if (entry.error) {
      const errDiv = document.createElement('div');
      errDiv.className = 'agy-log-error';
      errDiv.style.padding = '4px 6px';
      errDiv.textContent = entry.error;
      card.append(errDiv);
    } else if (entry.summary) {
      const sumDiv = document.createElement('div');
      sumDiv.className = 'agy-dispatch-summary';
      sumDiv.textContent = entry.summary;
      card.append(sumDiv);
    }
    return card;
  }

  function toolFailed(entry) {
    return entry.error || /^(ERROR|FAILED|FAILURE|ABORTED|CANCELLED)$/i.test(entry.state) ||
      /\[(?:ERROR|FAILED|FAILURE|ABORTED|CANCELLED)\]|\[DONE\] \((?![\d.]+s\))/.test(entry.text || '');
  }

  function toolGroup(entries, start) {
    const details = document.createElement('details');
    details.className = 'agy-tool-group';
    const first = entries[0];
    const key = JSON.stringify([sessionsState.projectId, activeTab, inspectedDispatchId, start, first.stepIndex, first.toolName]);
    details.open = expandedTools.has(key);
    details.ontoggle = () => {
      if (!details.isConnected) return;
      if (details.open) expandedTools.add(key);
      else expandedTools.delete(key);
    };
    const summary = document.createElement('summary');
    summary.onclick = event => {
      // Save the choice synchronously: the next streaming event may replace this DOM node before 'toggle'.
      event.preventDefault();
      details.open = !details.open;
      if (details.open) expandedTools.add(key);
      else expandedTools.delete(key);
    };
    const last = entries.at(-1);
    summary.textContent = tr(`工具日志 · ${entries.length} 条`, `Tool log · ${entries.length} events`) + ` · ${last.text || last.toolName}`;
    details.append(summary);
    for (const item of entries) {
      const row = document.createElement('div');
      row.className = 'agy-tool-chip';
      row.textContent = `⚙ ${item.text || item.toolName || 'tool'}`;
      details.append(row);
    }
    return details;
  }

  function renderActiveSession() {
    const isMaster = activeTab === 'master';
    const s = currentSessionObj();
    const readOnly = inspectingHistory();
    const anyRunning = Boolean(sessionsState.masterRunning || sessionsState.workerRunning || sessionsState.running);
    const activeDef = AGY_SESSION_STAGES.find(x => x.id === activeTab);

    drawer.querySelector('#agyDrawerTitle').textContent = tr('🧠 MorphoGem AI 主控台', '🧠 MorphoGem Master AI');
    const agent = isBlenderAgent();
    modeBar.hidden = !isMaster;
    masterMode.disabled = !isMaster || anyRunning;
    drawer.querySelector('#agyModeLabel').textContent = tr('主会话模式', 'Master mode');
    drawer.querySelector('#agyNodeModeOption').textContent = tr('节点工作流（默认）', 'Node workflow (default)');
    agentHint.hidden = !agent;
    drawer.querySelector('#agentCliSettings').hidden = false;
    renderStatusPill();
    agentHint.textContent = tr(
      '可直接从原画建模，在当前工作区内续跑。节点仅用于展示，不调度节点阶段或 Tripo。',
      'Model directly from concept art or resume in this workspace. Nodes are for display only. No node stages or Tripo are dispatched.'
    );
    host.classList.toggle('blender-agent-mode', agent);
    goalControlBar.hidden = !isMaster;
    drawer.querySelector('#agyFreshWorkersControl').hidden = agent;
    drawer.querySelector('#agyWorkerModelControl').hidden = agent;
    if (goalModeLabel) goalModeLabel.textContent = tr('🎯 Goal 自动闭环', '🎯 Goal Auto-Loop');
    if (freshWorkersLabel) freshWorkersLabel.textContent = tr('🧹 建模/打分每次新会话', '🧹 Fresh Worker Per Dispatch');
    if (goalMaxRoundsSelect) {
      for (const opt of goalMaxRoundsSelect.options) {
        opt.textContent = getLocale() === 'en' ? `${opt.value} rounds` : `${opt.value} 轮`;
      }
      goalModeToggle.disabled = anyRunning;
      goalMaxRoundsSelect.disabled = anyRunning || !goalModeToggle.checked;
      freshWorkersToggle.disabled = agent || anyRunning;
    }

    const showGoalBanner = Boolean(sessionsState.goalRunning && (sessionsState.goalRound || 0) > 0);
    goalBanner.hidden = !showGoalBanner;
    if (showGoalBanner) {
      const showFreshWorkers = !agent && freshWorkersToggle.checked;
      goalBanner.textContent = tr(
        `🎯 Goal 闭环模式推进中 · 第 ${sessionsState.goalRound} / ${sessionsState.maxGoalRounds || 8} 轮${showFreshWorkers ? '（每轮建模/打分均启动纯净新会话）' : ''}…`,
        `🎯 Goal Mode Active · Round ${sessionsState.goalRound}/${sessionsState.maxGoalRounds || 8}${showFreshWorkers ? ' (Fresh isolated workers)' : ''}...`
      );
    }

    workerBackBar.hidden = isMaster;
    if (!isMaster && activeDef) {
      workerBackLabel.textContent = readOnly
        ? tr(
            `「${activeDef.zh}」历史派发快照 #${inspectedDispatchId}（只读）`,
            `[${activeDef.en}] dispatch snapshot #${inspectedDispatchId} (Read-only)`
          )
        : tr(
            `正在查看「${activeDef.zh}」独立子会话日志（由主控按需派发）`,
            `Inspecting isolated [${activeDef.en}] worker dispatched by Master`
          );
      backToMasterBtn.textContent = tr('← 返回主控会话', '← Back to Master');
    }

    runBtn.textContent = isMaster ? tr('✨ 智能推进', '✨ Auto Advance') : tr('▶ 单独追跑', '▶ Re-Run Worker');
    stopBtn.textContent = tr('⏹ 停止', '⏹ Stop');
    resetBtn.textContent = tr('🔄 重置', '🔄 Reset');
    promptToggleBtn.textContent = showPromptPreview ? tr('📄 收起提示词', '📄 Hide Prompt') : tr('📄 提示词', '📄 Prompt');

    followupInput.placeholder = isMaster
      ? tr('直接对主控会话下达制作指令或沟通需求（自动派发子会话）…', 'Tell Master Studio what to build or adjust next...')
      : tr(`单独向「${activeDef ? stageLabel(activeDef) : activeTab}」子会话追问微调…`, `Send direct follow-up to [${activeTab}] worker...`);
    if (agent) followupInput.placeholder = tr('描述要从原画制作的模型，或说明如何继续…', 'Describe what to model from the concept art or how to continue…');
    if (readOnly) followupInput.placeholder = tr('历史派发日志只读', 'Read-only dispatch log');
    followupSendBtn.textContent = tr('发送', 'Send');

    if (s.conversationId) {
      convBadge.textContent = `${isMaster ? '主' : '子'}:${s.conversationId.slice(0, 8)}`;
      convBadge.title = `conversation_id: ${s.conversationId}`;
      convBadge.className = 'agy-conv-badge ready';
    } else {
      convBadge.textContent = readOnly ? tr('历史快照', 'Snapshot') : isMaster ? tr('新主会话', 'New Master') : tr('待派发', 'Idle Worker');
      convBadge.title = '';
      convBadge.className = 'agy-conv-badge';
    }

    turnsBadge.hidden = !Number.isInteger(s.turnCount) || s.turnCount < 0;
    turnsBadge.textContent = turnsBadge.hidden ? '' : tr(`${s.turnCount} 轮`, `${s.turnCount} turn(s)`);
    const totalTok = s.usage?.total_tokens;
    tokensBadge.hidden = !Number.isInteger(totalTok) || totalTok <= 0;
    tokensBadge.textContent = tokensBadge.hidden ? '' : `${totalTok} tok`;

    runBtn.disabled = readOnly || anyRunning || agent;
    runBtn.hidden = readOnly || agent || (isMaster ? Boolean(sessionsState.masterRunning) : Boolean(sessionsState.workerRunning));
    stopBtn.hidden = readOnly || !anyRunning;
    stopBtn.disabled = readOnly;
    resetBtn.disabled = readOnly || anyRunning;
    followupInput.disabled = readOnly;
    followupSendBtn.disabled = readOnly || (isMaster && !agent ? Boolean(sessionsState.masterRunning) : anyRunning);
    renderModelSelectors(readOnly || anyRunning);
    renderQuickChips(anyRunning);

    promptPre.hidden = !showPromptPreview;
    promptPre.textContent = s.lastPrompt || tr('（尚无发给 agy 的指令记录）', '(No prompt dispatched yet)');

    const wasAtBottom = logView.scrollHeight - logView.scrollTop - logView.clientHeight < 48;
    logView.replaceChildren();
    const logs = Array.isArray(s.logs) ? s.logs : [];
    if (!logs.length) {
      const empty = document.createElement('div');
      empty.className = 'agy-log-empty';
      empty.textContent = readOnly
        ? tr('该派发快照暂无可用日志。', 'No logs available for this dispatch snapshot.')
        : agent
        ? tr('在下方输入建模指令。例如：按主立绘创建白模。', 'Enter a modeling request below. For example: Build a clay model from the source image.')
        : isMaster
        ? tr(
            '这里是软件内置唯一 AI 主控会话。你可以直接对话下达整套/局部目标，或在画布节点上点击运行；主控会自动按需派发独立的「拆分图 / 做视图 / 做白模 / 上色展UV / 打分」子会话完成资源制作并汇总结论。',
            'Single Master Studio conversation. Chat naturally or trigger any node action — Master delegates asset tasks into isolated worker sessions (Split / Views / Clay / UV & Color / Scoring) and summarizes results here.'
          )
        : tr(
            `「${activeDef ? stageLabel(activeDef) : activeTab}」子会话目前尚未被派发。建议返回主控会话统一下达需求，也可直接在此单独追跑。`,
            `[${activeTab}] worker has not been dispatched yet. Trigger via Master Studio or send a direct follow-up below.`
          );
      logView.append(empty);
    } else {
      for (let i = 0; i < logs.length; i++) {
        const entry = logs[i];
        if (entry.kind === 'user') {
          const u = document.createElement('div');
          u.className = 'agy-log-user';
          u.textContent = `🧑 ${entry.text || ''}`;
          logView.append(u);
        } else if (entry.kind === 'dispatch') {
          logView.append(renderDispatchCard(entry));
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
          if (entry.kind === 'error' && (agent || unified || agyStatus.installed === false || (agyStatus.installed && !agyStatus.authenticated))) {
            const cfgBtn = document.createElement('button');
            cfgBtn.type = 'button';
            cfgBtn.className = 'ng-btn amber';
            cfgBtn.style.marginTop = '6px';
            cfgBtn.textContent = 'CLI · API Keys';
            cfgBtn.onclick = () => hooks.openAiConfig?.();
            box.append(cfgBtn);
          }
          logView.append(box);
        } else if (entry.kind === 'system') {
          const note = document.createElement('div');
          note.className = 'agy-log-sys';
          note.textContent = entry.text || '';
          logView.append(note);
        } else {
          const block = document.createElement('div');
          block.className = 'agy-log-text';
          block.textContent = entry.text || '';
          logView.append(block);
        }
      }
    }
    if (wasAtBottom) {
      logView.scrollTop = logView.scrollHeight;
    }
  }

  function renderAll() {
    renderStatusPill();
    renderTabs();
    renderActiveSession();
    const tbBtn = document.querySelector('#ngAgySessionsBtn');
    if (tbBtn) {
      tbBtn.classList.toggle('active', !drawer.hidden);
      tbBtn.classList.toggle('running', Boolean(sessionsState.masterRunning || sessionsState.workerRunning));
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
      renderModelSelectors(inspectingHistory() || sessionsState.running || sessionsState.masterRunning || sessionsState.workerRunning);
      hooks.onAgyStatusChange?.(agyStatus);
    }
    return agyStatus;
  }

  function refreshIfNeeded() {
    if (!checking && (probeFailed || !agyStatus.installed || !agyStatus.authenticated)) void refreshStatus();
  }

  function applySnapshot(data) {
    if (!data || typeof data !== 'object') return;
    if (data.projectId !== sessionsState.projectId) expandedTools.clear();
    sessionsState = {
      projectId: data.projectId,
      masterRunning: Boolean(data.masterRunning),
      workerRunning: Boolean(data.workerRunning),
      running: Boolean(data.running),
      goalRunning: Boolean(data.goalRunning),
      goalRound: data.goalRound || 0,
      maxGoalRounds: data.maxGoalRounds || 0,
      activeStage: data.activeStage || null,
      activeDispatchId: data.activeDispatchId || null,
      master: data.master || sessionsState.master,
      sessions: data.sessions || sessionsState.sessions,
      dispatches: Array.isArray(data.dispatches) ? data.dispatches : sessionsState.dispatches,
    };
  }

  async function refreshSessions() {
    try {
      const res = await fetch('/api/agy/sessions', {cache: 'no-store'});
      if (res.ok) {
        applySnapshot(await res.json());
        renderAll();
      }
    } catch {
      // ignore offline
    }
    return sessionsState;
  }

  function upsertInlineDispatch(dispatchRec) {
    if (!dispatchRec?.id) return;
    const dList = sessionsState.dispatches || (sessionsState.dispatches = []);
    const idx = dList.findIndex(d => d?.id === dispatchRec.id);
    if (idx >= 0) Object.assign(dList[idx], dispatchRec);
    else dList.push(dispatchRec);

    const mLogs = sessionsState.master?.logs || (sessionsState.master.logs = []);
    const existing = mLogs.find(e => e.kind === 'dispatch' && e.dispatchId === dispatchRec.id);
    const fields = {
      kind: 'dispatch',
      dispatchId: dispatchRec.id,
      stage: dispatchRec.stage,
      subStage: dispatchRec.subStage || dispatchRec.stage,
      taskBrief: dispatchRec.taskBrief || '',
      status: dispatchRec.status,
      freshSession: dispatchRec.freshSession !== false,
      goalRound: dispatchRec.goalRound ?? null,
      durationMs: dispatchRec.durationMs ?? null,
      model: dispatchRec.model || '',
      effort: dispatchRec.effort || '',
      scoreResults: dispatchRec.scoreResults || null,
      conversationId: dispatchRec.conversationId || '',
      summary: dispatchRec.summary || '',
      error: dispatchRec.error || '',
    };
    if (existing) Object.assign(existing, fields);
    else mLogs.push(fields);
  }

  function connectSse() {
    if (typeof EventSource === 'undefined' || eventSrc) return;
    try {
      eventSrc = new EventSource('/api/agy/events');
      eventSrc.onmessage = ev => {
        try {
          const data = JSON.parse(ev.data);
          if (data.event === 'init') {
            applySnapshot(data);
            renderAll();
            return;
          }
          if (data.event === 'session-reset') {
            expandedTools.clear();
            if (data.stage === 'all') {
              sessionsState.master = data.master || emptySess('master');
              sessionsState.sessions = data.sessions || sessionsState.sessions;
              sessionsState.dispatches = data.dispatches || [];
            } else if (data.stage === 'master' && data.session) {
              sessionsState.master = data.session;
              sessionsState.dispatches = data.dispatches || [];
            } else if (data.stage && data.session) {
              sessionsState.sessions[data.stage] = data.session;
            }
            renderAll();
            return;
          }
          if (data.event === 'dispatch-start' && data.dispatch) {
            sessionsState.workerRunning = true;
            sessionsState.running = true;
            sessionsState.activeStage = data.stage;
            sessionsState.activeDispatchId = data.dispatchId;
            upsertInlineDispatch(data.dispatch);
            renderAll();
            return;
          }
          if ((data.event === 'dispatch-complete' || data.event === 'dispatch-error') && data.dispatch) {
            sessionsState.workerRunning = false;
            sessionsState.activeDispatchId = null;
            sessionsState.running = Boolean(sessionsState.masterRunning);
            upsertInlineDispatch(data.dispatch);
            renderAll();
            return;
          }
          if (data.event === 'session-state' && data.stage && data.session) {
            if (data.stage === 'master') {
              sessionsState.master = data.session;
              sessionsState.masterRunning = data.session.status === 'running';
            } else {
              sessionsState.sessions[data.stage] = data.session;
              sessionsState.workerRunning = data.session.status === 'running' || sessionsState.workerRunning;
              if (data.session.status === 'running') sessionsState.activeStage = data.stage;
            }
            sessionsState.running = Boolean(sessionsState.masterRunning || sessionsState.workerRunning);
            renderAll();
            return;
          }
          if (data.event === 'text-delta' && data.stage) {
            const s = data.stage === 'master' ? sessionsState.master : sessionsState.sessions[data.stage];
            if (s) {
              const logs = s.logs || (s.logs = []);
              const last = logs[logs.length - 1];
              if (last && last.kind === 'text' && last.stepIndex === data.stepIndex) {
                last.text = `${last.text || ''}${data.text || ''}`;
              } else {
                logs.push({kind: 'text', stepIndex: data.stepIndex, text: data.text || ''});
              }
              if (data.stage === activeTab) renderActiveSession();
            }
            return;
          }
          if (data.event === 'tool-step' && data.stage) {
            const s = data.stage === 'master' ? sessionsState.master : sessionsState.sessions[data.stage];
            if (s) {
              const logs = s.logs || (s.logs = []);
              const dur = data.durationSec != null ? ` (${Number(data.durationSec).toFixed(2)}s)` : '';
              const err = data.error ? ` (${data.error})` : '';
              logs.push({kind: 'tool', stepIndex: data.stepIndex, toolName: data.toolName, state: data.state, error: data.error, text: `${data.toolName} [${data.state}]${dur}${err}`});
              if (data.stage === activeTab) renderActiveSession();
            }
            return;
          }
          if (['goal-round','run-complete','run-error'].includes(data.event) && data.stage === 'master') hooks.refreshAgentFlow?.();
          if (data.event === 'goal-round') {
            sessionsState.goalRunning = data.goalStatus === 'running';
            sessionsState.goalRound = data.round || 0;
            sessionsState.maxGoalRounds = data.maxGoalRounds || 0;
            renderAll();
            return;
          }
          if ((data.event === 'run-complete' || data.event === 'run-error') && data.stage && data.session) {
            if (data.stage === 'master') {
              sessionsState.master = data.session;
              sessionsState.masterRunning = false;
              sessionsState.goalRunning = false;
              if (Array.isArray(data.dispatches)) sessionsState.dispatches = data.dispatches;
            } else {
              sessionsState.sessions[data.stage] = data.session;
              sessionsState.workerRunning = false;
            }
            sessionsState.running = Boolean(sessionsState.masterRunning || sessionsState.workerRunning);
            if (!sessionsState.workerRunning) sessionsState.activeStage = sessionsState.masterRunning ? 'master' : null;
            renderAll();
            return;
          }
          if (data.event === 'loop-step' && data.stage) {
            sessionsState.workerRunning = true;
            sessionsState.running = true;
            sessionsState.activeStage = data.stage;
            renderAll();
          }
        } catch {
          // ignore malformed SSE
        }
      };
    } catch {
      eventSrc = null;
    }
  }

  window.addEventListener('beforeunload', () => {
    try { eventSrc?.close(); } catch {}
    eventSrc = null;
  });

  drawer.querySelector('#agyDrawerCloseBtn').onclick = () => {
    drawer.hidden = true;
    renderAll();
  };
  backToMasterBtn.onclick = () => {
    activeTab = 'master';
    inspectedDispatchId = null;
    renderAll();
  };
  goalModeToggle.onchange = () => renderActiveSession();
  async function saveQuickModelPatch(patch, label) {
    try {
      const res = await fetch('/api/system/settings', {
        method: 'POST',
        headers: {'Content-Type': 'application/json'},
        body: JSON.stringify(patch),
      });
      if (!res.ok) throw Error(`HTTP ${res.status}`);
      await refreshStatus();
      renderAll();
      if (!probeFailed) window.dispatchEvent(new CustomEvent('morphogem-agy-settings-changed', {detail: {status: agyStatus}}));
      hooks.toast?.(label);
    } catch (err) {
      hooks.toast?.(err?.message || String(err));
    }
  }
  quickMasterModelSelect.onchange = () => {
    const val = quickMasterModelSelect.value;
    void saveQuickModelPatch(
      {agyMasterModel: val},
      val ? tr(`🧠 主控模型已切换为 ${val}`, `🧠 Master model: ${val}`) : tr('🧠 主控模型已设为跟随全局默认', '🧠 Master model: global default')
    );
  };
  quickWorkerModelSelect.onchange = () => {
    const val = quickWorkerModelSelect.value;
    void saveQuickModelPatch(
      {agyWorkerModel: val},
      val ? tr(`⚙️ 子会话默认模型已设为 ${val}`, `⚙️ Worker model: ${val}`) : tr('⚙️ 子会话默认模型已设为跟随全局默认', '⚙️ Worker model: global default')
    );
  };
  quickStageModelSelect.onchange = () => {
    if (inspectingHistory() || !AGY_STAGE_IDS.includes(activeTab)) return;
    const val = quickStageModelSelect.value;
    void saveQuickModelPatch(
      {agyStageModels: {[activeTab]: val}},
      val ? tr(`🤖 「${activeTab}」已指定模型 ${val}`, `🤖 [${activeTab}] model: ${val}`) : tr(`🤖 「${activeTab}」已恢复跟随子会话默认`, `🤖 [${activeTab}] model: worker default`)
    );
  };
  statusPill.onclick = () => hooks.openAiConfig?.();
  drawer.querySelector('#agentCliSettings').onclick = () => hooks.openAiConfig?.();
  window.addEventListener('morphogem-ai-config-changed', refreshAgentCli);
  masterMode.onchange = () => {
    hooks.showAgentFlow?.(isBlenderAgent());
    if (isBlenderAgent()) void refreshAgentCli();
    renderActiveSession();
    followupInput.focus?.();
  };
  runBtn.onclick = () => {
    if (inspectingHistory() || isBlenderAgent() || runBtn.disabled) return;
    if (activeTab === 'master') void hooks.runAgyMaster?.({...getGoalOptions()});
    else void hooks.runAgyStage?.(activeTab, null, {});
  };
  stopBtn.onclick = () => {
    if (!inspectingHistory() && !stopBtn.hidden) void hooks.stopAgyRun?.();
  };
  resetBtn.onclick = async () => {
    if (inspectingHistory() || resetBtn.disabled) return;
    const stage = activeTab;
    try {
      const res = await fetch('/api/agy/reset-session', {
        method: 'POST',
        headers: {'Content-Type': 'application/json'},
        body: JSON.stringify({stage}),
      });
      if (res.ok) {
        applySnapshot(await res.json());
        renderAll();
        hooks.toast?.(
          stage === 'master'
            ? tr('✓ 已重置主控会话上下文', '✓ Reset Master Studio session')
            : tr(`✓ 已重置「${stage}」子会话`, `✓ Reset [${stage}] worker session`)
        );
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
    if (inspectingHistory() || followupSendBtn.disabled) return;
    const msg = followupInput.value.trim();
    if (!msg) return;
    followupInput.value = '';
    if (activeTab === 'master') {
      const {goalMode, maxGoalRounds, freshWorkers} = getGoalOptions();
      await hooks.runAgyMaster?.({
        userMessage: msg, goalMode, maxGoalRounds,
        ...(isBlenderAgent() ? {blenderAgent: true} : {freshWorkers}),
      });
    } else {
      await hooks.runAgyStage?.(activeTab, null, {userMessage: msg});
    }
  };

  onLocaleChange(() => renderAll());
  void refreshAgentCli();
  void refreshStatus();
  void refreshSessions();
  connectSse();

  return {
    syncMasterMode: visible => {
      const mode = visible ? 'blender' : 'nodes';
      if (masterMode.value === mode && activeTab === 'master' && !inspectedDispatchId) return;
      activeTab = 'master';
      inspectedDispatchId = null;
      masterMode.value = mode;
      if (visible) void refreshAgentCli();
      renderAll();
    },
    openBlenderAgent: () => {
      activeTab = 'master';
      inspectedDispatchId = null;
      masterMode.value = 'blender';
      goalModeToggle.checked = true;
      drawer.hidden = false;
      void refreshAgentCli();
      renderAll();
    },
    openDrawer: (tabId = null) => {
      refreshIfNeeded();
      if (ALL_TAB_IDS.includes(tabId)) {
        activeTab = tabId;
        inspectedDispatchId = null;
      }
      drawer.hidden = false;
      renderAll();
    },
    closeDrawer: () => {
      drawer.hidden = true;
      renderAll();
    },
    toggleDrawer: (tabId = null) => {
      if (ALL_TAB_IDS.includes(tabId)) {
        activeTab = tabId;
        inspectedDispatchId = null;
        drawer.hidden = false;
      } else {
        drawer.hidden = !drawer.hidden;
      }
      if (!drawer.hidden) refreshIfNeeded();
      renderAll();
    },
    setActiveStage: tabId => {
      if (ALL_TAB_IDS.includes(tabId)) {
        activeTab = tabId;
        inspectedDispatchId = null;
        renderAll();
      }
    },
    getGoalOptions,
    refreshSessions,
    refreshStatus,
    getSessionsState: () => sessionsState,
    getAgyStatus: () => agyStatus,
    isOpen: () => !drawer.hidden,
  };
}
