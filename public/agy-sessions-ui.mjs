// MorphoGem In-App Antigravity CLI (agy) 5-Session Console Drawer UI
import {tr, getLocale, onLocaleChange} from './i18n.mjs';
import {AGY_SESSION_STAGES, AGY_STAGE_IDS} from './node-graph.mjs';

export function initAgySessionsUI(hooks = {}) {
  const host = document.querySelector('#nodeGraphWorkspace') || document.body;

  const drawer = document.createElement('aside');
  drawer.id = 'agySessionsDrawer';
  drawer.className = 'agy-sessions-drawer';
  drawer.hidden = true;
  drawer.setAttribute('aria-label', 'agy CLI 5-Session Console');
  drawer.innerHTML = `
    <div class="agy-drawer-head">
      <div class="agy-drawer-title-row">
        <strong id="agyDrawerTitle">🤖 agy CLI 五会话工作台</strong>
        <button type="button" id="agyDrawerStatusPill" class="sys-tag warn" title="点击配置 agy CLI 路径、模型与登录状态">检测中…</button>
      </div>
      <button type="button" id="agyDrawerCloseBtn" class="agy-icon-btn" title="收起控制台">×</button>
    </div>

    <div class="agy-stage-tabs" id="agyStageTabs" role="tablist"></div>

    <div class="agy-meta-bar">
      <div class="agy-meta-badges">
        <span id="agyConvBadge" class="agy-conv-badge" title="">会话未建立</span>
        <span id="agyTurnsBadge" class="agy-stat-badge">0 轮</span>
        <span id="agyTokensBadge" class="agy-stat-badge">0 tok</span>
      </div>
      <div class="agy-meta-actions">
        <button type="button" id="agyDrawerRunStageBtn" class="ng-btn primary">▶ 运行本阶段</button>
        <button type="button" id="agyDrawerStopBtn" class="ng-btn danger" hidden>⏹ 停止</button>
        <button type="button" id="agyDrawerResetBtn" class="ng-btn" title="仅清空并重置当前阶段的独立会话上下文">🔄 重置</button>
        <button type="button" id="agyDrawerPromptToggleBtn" class="ng-btn" title="查看本阶段最近一次发给 agy 的完整指令">📄 提示词</button>
      </div>
    </div>

    <pre id="agyDrawerPromptPre" class="agy-prompt-pre" hidden></pre>

    <div id="agyLogViewport" class="agy-log-view"></div>

    <form id="agyFollowupForm" class="agy-followup-bar">
      <input
        type="text"
        id="agyFollowupInput"
        class="ng-input"
        autocomplete="off"
        placeholder="在此阶段独立会话中向 agy 发送追加指令 / 微调要求…"
      >
      <button type="submit" id="agyFollowupSendBtn" class="ng-btn emerald">发送</button>
    </form>
  `;
  host.append(drawer);

  const tabsEl = drawer.querySelector('#agyStageTabs');
  const statusPill = drawer.querySelector('#agyDrawerStatusPill');
  const convBadge = drawer.querySelector('#agyConvBadge');
  const turnsBadge = drawer.querySelector('#agyTurnsBadge');
  const tokensBadge = drawer.querySelector('#agyTokensBadge');
  const runBtn = drawer.querySelector('#agyDrawerRunStageBtn');
  const stopBtn = drawer.querySelector('#agyDrawerStopBtn');
  const resetBtn = drawer.querySelector('#agyDrawerResetBtn');
  const promptToggleBtn = drawer.querySelector('#agyDrawerPromptToggleBtn');
  const promptPre = drawer.querySelector('#agyDrawerPromptPre');
  const logView = drawer.querySelector('#agyLogViewport');
  const followupForm = drawer.querySelector('#agyFollowupForm');
  const followupInput = drawer.querySelector('#agyFollowupInput');
  const followupSendBtn = drawer.querySelector('#agyFollowupSendBtn');

  let activeStage = 'split';
  let agyStatus = {installed: false, authenticated: false, agyPath: '', version: '', model: ''};
  let sessionsState = {
    running: false,
    activeStage: null,
    sessions: Object.fromEntries(AGY_STAGE_IDS.map(id => [id, {stage: id, conversationId: '', status: 'idle', turnCount: 0, logs: []}])),
  };
  let eventSrc = null;
  let showPromptPreview = false;

  function stageLabel(stageDef) {
    return getLocale() === 'en' ? stageDef.en : stageDef.zh;
  }

  function renderTabs() {
    tabsEl.replaceChildren();
    for (const def of AGY_SESSION_STAGES) {
      const s = sessionsState.sessions?.[def.id] || {status: 'idle', turnCount: 0};
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.role = 'tab';
      btn.className = `agy-stage-tab${activeStage === def.id ? ' active' : ''}`;
      btn.dataset.agyStage = def.id;
      btn.setAttribute('aria-selected', activeStage === def.id ? 'true' : 'false');

      const dot = document.createElement('span');
      dot.className = `agy-dot ${s.status || 'idle'}`;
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
        activeStage = def.id;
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

  function renderActiveSession() {
    const s = sessionsState.sessions?.[activeStage] || {status: 'idle', conversationId: '', turnCount: 0, logs: []};
    const isThisRunning = Boolean(sessionsState.running && sessionsState.activeStage === activeStage) || s.status === 'running';
    const anyRunning = Boolean(sessionsState.running);

    drawer.querySelector('#agyDrawerTitle').textContent = tr('🤖 agy CLI 五会话工作台', '🤖 agy CLI 5-Session Console');
    runBtn.textContent = tr('▶ 运行本阶段', '▶ Run Stage');
    stopBtn.textContent = tr('⏹ 停止', '⏹ Stop');
    resetBtn.textContent = tr('🔄 重置', '🔄 Reset');
    promptToggleBtn.textContent = showPromptPreview ? tr('📄 收起提示词', '📄 Hide Prompt') : tr('📄 提示词', '📄 Prompt');
    followupInput.placeholder = tr(
      `在「${stageLabel(AGY_SESSION_STAGES.find(x => x.id === activeStage) || AGY_SESSION_STAGES[0])}」独立会话中发送追加指令…`,
      `Send follow-up instruction in isolated [${activeStage}] session...`
    );
    followupSendBtn.textContent = tr('发送', 'Send');

    if (s.conversationId) {
      convBadge.textContent = `ID:${s.conversationId.slice(0, 8)}`;
      convBadge.title = `conversation_id: ${s.conversationId}`;
      convBadge.className = 'agy-conv-badge ready';
    } else {
      convBadge.textContent = tr('新会话 (待首轮)', 'New Session');
      convBadge.title = '';
      convBadge.className = 'agy-conv-badge';
    }

    turnsBadge.textContent = tr(`${s.turnCount || 0} 轮`, `${s.turnCount || 0} turn(s)`);
    const totalTok = Number(s.usage?.total_tokens || 0);
    tokensBadge.textContent = totalTok > 0 ? `${totalTok} tok` : '0 tok';

    runBtn.disabled = anyRunning;
    runBtn.hidden = isThisRunning;
    stopBtn.hidden = !anyRunning;
    resetBtn.disabled = anyRunning;
    followupSendBtn.disabled = anyRunning;

    promptPre.hidden = !showPromptPreview;
    promptPre.textContent = s.lastPrompt || tr('（本阶段尚未发出指令）', '(No prompt dispatched yet in this stage)');

    // Render logs
    const wasAtBottom = logView.scrollHeight - logView.scrollTop - logView.clientHeight < 48;
    logView.replaceChildren();
    const logs = Array.isArray(s.logs) ? s.logs : [];
    if (!logs.length) {
      const empty = document.createElement('div');
      empty.className = 'agy-log-empty';
      empty.textContent = tr(
        `当前处于「${stageLabel(AGY_SESSION_STAGES.find(x => x.id === activeStage) || AGY_SESSION_STAGES[0])}」独立会话。点击「▶ 运行本阶段」或在节点卡片点击运行，所有过程将在软件内实时流式展示，并与其它 4 个阶段严格隔离上下文。`,
        `Isolated [${activeStage}] session ready. Click "Run Stage" or trigger from a node card to run agy CLI directly in-app with separate conversation history.`
      );
      logView.append(empty);
    } else {
      for (const entry of logs) {
        if (entry.kind === 'tool') {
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
      tbBtn.classList.toggle('running', Boolean(sessionsState.running));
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

  async function refreshSessions() {
    try {
      const res = await fetch('/api/agy/sessions', {cache: 'no-store'});
      if (res.ok) {
        const data = await res.json();
        sessionsState = {
          running: Boolean(data.running),
          activeStage: data.activeStage || null,
          sessions: data.sessions || sessionsState.sessions,
        };
        renderAll();
      }
    } catch {
      // ignore offline
    }
    return sessionsState;
  }

  function connectSse() {
    if (typeof EventSource === 'undefined' || eventSrc) return;
    try {
      eventSrc = new EventSource('/api/agy/events');
      eventSrc.onmessage = ev => {
        try {
          const data = JSON.parse(ev.data);
          if (data.event === 'init' || data.event === 'session-reset') {
            sessionsState = {
              running: Boolean(data.running),
              activeStage: data.activeStage || null,
              sessions: data.sessions || sessionsState.sessions,
            };
            renderAll();
            return;
          }
          if (data.event === 'session-state' && data.stage && data.session) {
            sessionsState.sessions[data.stage] = data.session;
            sessionsState.running = data.session.status === 'running' || sessionsState.running;
            if (data.session.status === 'running') sessionsState.activeStage = data.stage;
            renderAll();
            return;
          }
          if (data.event === 'text-delta' && data.stage) {
            const s = sessionsState.sessions[data.stage];
            if (s) {
              const logs = s.logs || (s.logs = []);
              const last = logs[logs.length - 1];
              if (last && last.kind === 'text' && last.stepIndex === data.stepIndex) {
                last.text = `${last.text || ''}${data.text || ''}`;
              } else {
                logs.push({kind: 'text', stepIndex: data.stepIndex, text: data.text || ''});
              }
              if (data.stage === activeStage) renderActiveSession();
            }
            return;
          }
          if (data.event === 'tool-step' && data.stage) {
            const s = sessionsState.sessions[data.stage];
            if (s) {
              const logs = s.logs || (s.logs = []);
              const dur = data.durationSec != null ? ` (${Number(data.durationSec).toFixed(2)}s)` : '';
              const err = data.error ? ` (${data.error})` : '';
              logs.push({kind: 'tool', toolName: data.toolName, text: `${data.toolName} [${data.state}]${dur}${err}`});
              if (data.stage === activeStage) renderActiveSession();
            }
            return;
          }
          if ((data.event === 'run-complete' || data.event === 'run-error') && data.stage && data.session) {
            sessionsState.sessions[data.stage] = data.session;
            sessionsState.running = false;
            sessionsState.activeStage = null;
            renderAll();
            return;
          }
          if (data.event === 'loop-step' && data.stage) {
            activeStage = data.stage;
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

  // Button bindings
  drawer.querySelector('#agyDrawerCloseBtn').onclick = () => {
    drawer.hidden = true;
    renderAll();
  };
  statusPill.onclick = () => hooks.openSettings?.('agy');
  runBtn.onclick = () => void hooks.runAgyStage?.(activeStage, null, {});
  stopBtn.onclick = () => void hooks.stopAgyRun?.();
  resetBtn.onclick = async () => {
    try {
      const res = await fetch('/api/agy/reset-session', {
        method: 'POST',
        headers: {'Content-Type': 'application/json'},
        body: JSON.stringify({stage: activeStage}),
      });
      if (res.ok) {
        const data = await res.json();
        sessionsState.sessions = data.sessions || sessionsState.sessions;
        renderAll();
        hooks.toast?.(tr(`✓ 已重置「${activeStage}」独立会话`, `✓ Reset isolated [${activeStage}] session`));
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
    await hooks.runAgyStage?.(activeStage, null, {userMessage: msg});
  };

  onLocaleChange(() => renderAll());
  void refreshStatus();
  void refreshSessions();
  connectSse();

  return {
    openDrawer: (stageId = null) => {
      if (AGY_STAGE_IDS.includes(stageId)) activeStage = stageId;
      drawer.hidden = false;
      renderAll();
    },
    closeDrawer: () => {
      drawer.hidden = true;
      renderAll();
    },
    toggleDrawer: (stageId = null) => {
      if (AGY_STAGE_IDS.includes(stageId)) {
        activeStage = stageId;
        drawer.hidden = false;
      } else {
        drawer.hidden = !drawer.hidden;
      }
      renderAll();
    },
    setActiveStage: stageId => {
      if (AGY_STAGE_IDS.includes(stageId)) {
        activeStage = stageId;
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
