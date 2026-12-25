// MorphoGem Unified Single-Session AI Assistant Console UI (No Sub-Session Tabs, No Goal Mode Toggle)
import {tr, getLocale, onLocaleChange} from './i18n.mjs';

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
        <button type="button" id="agyDrawerStopBtn" class="ng-btn danger" hidden>⏹ 停止</button>
        <button type="button" id="agyDrawerResetBtn" class="ng-btn" title="重置当前会话上下文">🔄 重置</button>
        <button type="button" id="agyDrawerPromptToggleBtn" class="ng-btn" title="查看最近一次发送的完整指令">📄 提示词</button>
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
        placeholder="描述要从原画制作的 3D 模型（自动识别柔体走 Tripo / 硬表面 Blender 白模 + Tripo 上色）…"
      >
      <button type="submit" id="agyFollowupSendBtn" class="ng-btn emerald">发送</button>
    </form>
  `;
  host.append(drawer);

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
  const expandedTools = new Set();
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
        body: JSON.stringify({action: 'cli-list'}),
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
    const anyRunning = Boolean(sessionsState.masterRunning || sessionsState.workerRunning || sessionsState.running);

    drawer.querySelector('#agyDrawerTitle').textContent = tr('🧠 MorphoGem AI 助手', '🧠 MorphoGem AI');
    renderStatusPill();

    runningBanner.hidden = !anyRunning;
    if (anyRunning) {
      const rTxt = sessionsState.round > 0
        ? tr(` · 推进中 (第 ${sessionsState.round} 步)`, ` · Step ${sessionsState.round}`)
        : '';
      runningBanner.textContent = tr(
        `✨ 综合建模流程执行中${rTxt}（柔体→Tripo · 硬表面→Blender白模+Tripo上色）…`,
        `✨ Hybrid pipeline running${rTxt} (Soft→Tripo · Hard→Blender Clay+Tripo)…`
      );
    }

    stopBtn.textContent = tr('⏹ 停止', '⏹ Stop');
    resetBtn.textContent = tr('🔄 重置', '🔄 Reset');
    promptToggleBtn.textContent = showPromptPreview ? tr('📄 收起提示词', '📄 Hide Prompt') : tr('📄 提示词', '📄 Prompt');
    followupInput.placeholder = tr(
      '描述要从原画制作的模型（自动拆分：柔体直出 Tripo，硬表面 Blender 白模 + Tripo 上色）…',
      'Describe what to build from concept art (auto-splits Soft→Tripo & Hard→Blender Clay + Tripo)…'
    );
    followupSendBtn.textContent = tr('发送', 'Send');

    if (s.conversationId) {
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
    if (!logs.length) {
      const empty = document.createElement('div');
      empty.className = 'agy-log-empty';
      empty.textContent = tr(
        '上传主立绘后，在下方直接描述需求即可启动统一综合建模流程：系统会自动拆分模型，柔体四视图直连 Tripo 建模上色，硬表面先走 BlenderMCP 出高精度白模再送 Tripo 上色，全部件自动汇入「合并模型」3D 视口。',
        'Upload concept art and describe what to build below. The unified hybrid pipeline automatically splits parts: soft/organic views go directly to Tripo, hard-surface parts build clay in BlenderMCP then retexture in Tripo, and all parts sync straight into the 3D Assembly Viewport.'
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
          // Keep lightweight inline status summary without sub-session navigation tabs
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
          if (isTripoAuthPrompt(entry.text)) {
            box.append(renderTripoShortcutButton());
          } else if (entry.kind === 'error' && (unified || agyStatus.installed === false || (agyStatus.installed && !agyStatus.authenticated))) {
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
          if (isTripoAuthPrompt(entry.text)) {
            note.append(document.createElement('br'), renderTripoShortcutButton());
          }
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
    if (data.projectId !== sessionsState.projectId) expandedTools.clear();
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
            if ((data.stage === 'all' || data.stage === 'master') && (data.master || data.session)) {
              sessionsState.master = data.master || data.session || emptySess();
            }
            renderAll();
            return;
          }
          if (data.event === 'session-state' && data.stage === 'master' && data.session) {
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
            hooks.refreshAgentFlow?.();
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
  window.addEventListener('morphogem-ai-config-changed', refreshAgentCli);

  stopBtn.onclick = () => {
    if (!stopBtn.hidden) void hooks.stopAgyRun?.();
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
    followupInput.value = '';
    await hooks.runAgyMaster?.({userMessage: msg, blenderAgent: true});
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
      renderAll();
    },
    openDrawer: () => {
      refreshIfNeeded();
      drawer.hidden = false;
      renderAll();
    },
    closeDrawer: () => {
      drawer.hidden = true;
      renderAll();
    },
    toggleDrawer: () => {
      drawer.hidden = !drawer.hidden;
      if (!drawer.hidden) refreshIfNeeded();
      renderAll();
    },
    setActiveStage: () => {},
    getGoalOptions: () => ({goalMode: true, maxGoalRounds: 12, freshWorkers: true}),
    refreshSessions,
    refreshStatus,
    getSessionsState: () => sessionsState,
    getAgyStatus: () => agyStatus,
    isOpen: () => !drawer.hidden,
  };
}
