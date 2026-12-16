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

    <div id="agyWorkerBackBar" class="agy-worker-back-bar" hidden>
      <span id="agyWorkerBackLabel">正在查看派发子会话执行日志</span>
      <button type="button" id="agyBackToMasterBtn" class="ng-btn">← 返回主控会话</button>
    </div>

    <div class="agy-meta-bar">
      <div class="agy-meta-badges">
        <span id="agyConvBadge" class="agy-conv-badge" title="">新主会话</span>
        <span id="agyTurnsBadge" class="agy-stat-badge">0 轮</span>
        <span id="agyTokensBadge" class="agy-stat-badge">0 tok</span>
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
  let agyStatus = {installed: false, authenticated: false, agyPath: '', version: '', model: ''};
  const emptySess = id => ({stage: id, conversationId: '', status: 'idle', turnCount: 0, logs: []});
  let sessionsState = {
    masterRunning: false,
    workerRunning: false,
    running: false,
    activeStage: null,
    activeDispatchId: null,
    master: emptySess('master'),
    sessions: Object.fromEntries(AGY_STAGE_IDS.map(id => [id, emptySess(id)])),
    dispatches: [],
  };
  let eventSrc = null;
  let showPromptPreview = false;

  function stageLabel(def) {
    return getLocale() === 'en' ? def.en : def.zh;
  }

  function currentSessionObj() {
    if (activeTab === 'master') return sessionsState.master || emptySess('master');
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
        renderAll();
      };
      tabsEl.append(btn);
    }
  }

  function renderStatusPill() {
    if (!agyStatus.installed) {
      statusPill.className = 'sys-tag warn';
      statusPill.textContent = tr('⚠ agy 未安装', '⚠ agy Missing');
    } else if (!agyStatus.authenticated) {
      statusPill.className = 'sys-tag warn';
      statusPill.textContent = tr('🔑 待登录 agy', '🔑 Sign In agy');
    } else {
      statusPill.className = 'sys-tag ok';
      const mdl = agyStatus.model ? ` · ${agyStatus.model}` : '';
      statusPill.textContent = `✓ agy${mdl}`;
    }
  }

  function renderQuickChips(anyBusy) {
    quickBar.hidden = activeTab !== 'master';
    if (activeTab !== 'master') return;
    quickBar.replaceChildren();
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
      b.onclick = () => void hooks.runAgyMaster?.({intentStage: item.stage});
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
    inspectBtn.textContent = tr('🔍 子会话日志', '🔍 Worker Log');
    inspectBtn.onclick = () => {
      activeTab = entry.stage;
      renderAll();
    };
    head.append(title, inspectBtn);
    card.append(head);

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

  function renderActiveSession() {
    const isMaster = activeTab === 'master';
    const s = currentSessionObj();
    const anyRunning = Boolean(sessionsState.masterRunning || sessionsState.workerRunning || sessionsState.running);
    const activeDef = AGY_SESSION_STAGES.find(x => x.id === activeTab);

    drawer.querySelector('#agyDrawerTitle').textContent = tr('🧠 MorphoGem AI 主控台', '🧠 MorphoGem Master AI');
    workerBackBar.hidden = isMaster;
    if (!isMaster && activeDef) {
      workerBackLabel.textContent = tr(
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
    followupSendBtn.textContent = tr('发送', 'Send');

    if (s.conversationId) {
      convBadge.textContent = `${isMaster ? '主' : '子'}:${s.conversationId.slice(0, 8)}`;
      convBadge.title = `conversation_id: ${s.conversationId}`;
      convBadge.className = 'agy-conv-badge ready';
    } else {
      convBadge.textContent = isMaster ? tr('新主会话', 'New Master') : tr('待派发', 'Idle Worker');
      convBadge.title = '';
      convBadge.className = 'agy-conv-badge';
    }

    turnsBadge.textContent = tr(`${s.turnCount || 0} 轮`, `${s.turnCount || 0} turn(s)`);
    const totalTok = Number(s.usage?.total_tokens || 0);
    tokensBadge.textContent = totalTok > 0 ? `${totalTok} tok` : '0 tok';

    runBtn.disabled = anyRunning;
    runBtn.hidden = isMaster ? Boolean(sessionsState.masterRunning) : Boolean(sessionsState.workerRunning);
    stopBtn.hidden = !anyRunning;
    resetBtn.disabled = anyRunning;
    followupSendBtn.disabled = isMaster ? Boolean(sessionsState.masterRunning) : anyRunning;
    renderQuickChips(anyRunning);

    promptPre.hidden = !showPromptPreview;
    promptPre.textContent = s.lastPrompt || tr('（尚无发给 agy 的指令记录）', '(No prompt dispatched yet)');

    const wasAtBottom = logView.scrollHeight - logView.scrollTop - logView.clientHeight < 48;
    logView.replaceChildren();
    const logs = Array.isArray(s.logs) ? s.logs : [];
    if (!logs.length) {
      const empty = document.createElement('div');
      empty.className = 'agy-log-empty';
      empty.textContent = isMaster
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
      for (const entry of logs) {
        if (entry.kind === 'user') {
          const u = document.createElement('div');
          u.className = 'agy-log-user';
          u.textContent = `🧑 ${entry.text || ''}`;
          logView.append(u);
        } else if (entry.kind === 'dispatch') {
          logView.append(renderDispatchCard(entry));
        } else if (entry.kind === 'tool') {
          const row = document.createElement('div');
          row.className = 'agy-tool-chip';
          row.textContent = `⚙ ${entry.text || entry.toolName || 'tool'}`;
          logView.append(row);
        } else if (entry.kind === 'error') {
          const box = document.createElement('div');
          box.className = 'agy-log-error';
          const msg = document.createElement('div');
          msg.textContent = `✖ ${entry.text || 'Error'}`;
          box.append(msg);
          if (!agyStatus.installed || !agyStatus.authenticated) {
            const cfgBtn = document.createElement('button');
            cfgBtn.type = 'button';
            cfgBtn.className = 'ng-btn amber';
            cfgBtn.style.marginTop = '6px';
            cfgBtn.textContent = tr('⚙ 打开 agy CLI 设置 / 登录', '⚙ Open agy CLI Settings');
            cfgBtn.onclick = () => hooks.openSettings?.('agy');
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

  async function refreshStatus() {
    try {
      const res = await fetch('/api/agy/status', {cache: 'no-store'});
      if (res.ok) {
        agyStatus = await res.json();
        renderStatusPill();
        hooks.onAgyStatusChange?.(agyStatus);
      }
    } catch {
      // ignore offline
    }
    return agyStatus;
  }

  function applySnapshot(data) {
    if (!data || typeof data !== 'object') return;
    sessionsState = {
      masterRunning: Boolean(data.masterRunning),
      workerRunning: Boolean(data.workerRunning),
      running: Boolean(data.running),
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
    const mLogs = sessionsState.master?.logs || (sessionsState.master.logs = []);
    const existing = mLogs.find(e => e.kind === 'dispatch' && e.dispatchId === dispatchRec.id);
    const fields = {
      kind: 'dispatch',
      dispatchId: dispatchRec.id,
      stage: dispatchRec.stage,
      subStage: dispatchRec.subStage || dispatchRec.stage,
      taskBrief: dispatchRec.taskBrief || '',
      status: dispatchRec.status,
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
              logs.push({kind: 'tool', toolName: data.toolName, text: `${data.toolName} [${data.state}]${dur}${err}`});
              if (data.stage === activeTab) renderActiveSession();
            }
            return;
          }
          if ((data.event === 'run-complete' || data.event === 'run-error') && data.stage && data.session) {
            if (data.stage === 'master') {
              sessionsState.master = data.session;
              sessionsState.masterRunning = false;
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
    renderAll();
  };
  statusPill.onclick = () => hooks.openSettings?.('agy');
  runBtn.onclick = () => {
    if (activeTab === 'master') void hooks.runAgyMaster?.({});
    else void hooks.runAgyStage?.(activeTab, null, {});
  };
  stopBtn.onclick = () => void hooks.stopAgyRun?.();
  resetBtn.onclick = async () => {
    try {
      const res = await fetch('/api/agy/reset-session', {
        method: 'POST',
        headers: {'Content-Type': 'application/json'},
        body: JSON.stringify({stage: activeTab}),
      });
      if (res.ok) {
        applySnapshot(await res.json());
        renderAll();
        hooks.toast?.(
          activeTab === 'master'
            ? tr('✓ 已重置主控会话上下文', '✓ Reset Master Studio session')
            : tr(`✓ 已重置「${activeTab}」子会话`, `✓ Reset [${activeTab}] worker session`)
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
    const msg = followupInput.value.trim();
    if (!msg) return;
    followupInput.value = '';
    if (activeTab === 'master') {
      await hooks.runAgyMaster?.({userMessage: msg});
    } else {
      await hooks.runAgyStage?.(activeTab, null, {userMessage: msg});
    }
  };

  onLocaleChange(() => renderAll());
  void refreshStatus();
  void refreshSessions();
  connectSse();

  return {
    openDrawer: (tabId = null) => {
      if (ALL_TAB_IDS.includes(tabId)) activeTab = tabId;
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
        drawer.hidden = false;
      } else {
        drawer.hidden = !drawer.hidden;
      }
      renderAll();
    },
    setActiveStage: tabId => {
      if (ALL_TAB_IDS.includes(tabId)) {
        activeTab = tabId;
        renderAll();
      }
    },
    refreshSessions,
    refreshStatus,
    getSessionsState: () => sessionsState,
    getAgyStatus: () => agyStatus,
    isOpen: () => !drawer.hidden,
  };
}
