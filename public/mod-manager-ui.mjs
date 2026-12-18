import {AGY_SESSION_STAGES, serializeGraphAsTemplate, extractBranchPreset, ensureNodeGraph} from './node-graph.mjs';

import {onLocaleChange, tr} from './i18n.mjs';
import {schedulerSettings, schedulerLimits} from './scheduler-settings.mjs';

const AUTHOR_STORAGE_KEY = 'morphogem.modAuthorName';

function mountSchedulerSettings(settingsProject) {
  const box = document.createElement('div');
  box.className = 'settings-engine-box';
  const flags = ['enabled', 'adaptive', 'resume'];
  const limits = Object.keys(schedulerLimits).filter(key => key !== 'flow');
  const keys = [...flags, ...limits];
  box.innerHTML = `
    <div class="settings-sec-head"><h3 id="schedulerTitle"></h3></div>
    <div style="display:flex;flex-wrap:wrap;gap:10px">
      ${flags.map(key => `<label><input id="scheduler-${key}" type="checkbox"> <span id="scheduler-${key}-label"></span></label>`).join('')}
    </div>
    <div style="display:flex;flex-wrap:wrap;gap:10px;margin-top:8px">
      ${limits.map(key => `<label class="ng-field"><span id="scheduler-${key}-label"></span>
        <select class="ng-select" id="scheduler-${key}">${Array.from({length:schedulerLimits[key]}, (_, i) => `<option>${i + 1}</option>`).join('')}</select>
      </label>`).join('')}
    </div>
    <p id="schedulerHint" class="small-note"></p>
    <button id="saveSchedulerBtn" type="button" class="ng-btn primary"></button>
    <span id="schedulerMsg" class="small-note" role="status"></span>`;
  settingsProject.before(box);
  const get = id => box.querySelector(`#${id}`);
  const field = key => get(`scheduler-${key}`);
  const save = get('saveSchedulerBtn');
  const msg = get('schedulerMsg');
  function translate() {
    get('schedulerTitle').textContent = tr('任务调度', 'Task scheduling');
    const labels = {
      enabled: tr('启用并发', 'Enable parallel tasks'),
      adaptive: tr('遇到 503 时自动降低并发', 'Reduce concurrency on HTTP 503'),
      resume: tr('恢复中断的任务', 'Resume interrupted tasks'),
      image: tr('生图', 'Image generation'), audit: tr('审核', 'Audit'),
      blender: 'Blender', local: tr('本地任务', 'Local tasks'),
    };
    for (const key of keys) get(`scheduler-${key}-label`).textContent = labels[key];
    get('schedulerHint').textContent = tr('Flow 并发固定为 1。已通过审核的正面图强制锁定，无法关闭。', 'Flow runs one task at a time. Approved front views are always locked.');
    save.textContent = tr('保存调度设置', 'Save scheduling settings');
    msg.textContent = '';
  }
  translate();
  onLocaleChange(translate);
  let revision = 0;
  function apply(data) {
    const cfg = schedulerSettings(data);
    for (const key of flags) field(key).checked = cfg[key];
    for (const key of limits) field(key).value = String(cfg[key]);
    msg.textContent = '';
  }
  apply({});
  box.onchange = () => { revision++; msg.textContent = ''; };
  save.onclick = async () => {
    const scheduler = {};
    for (const key of flags) scheduler[key] = field(key).checked;
    for (const key of limits) scheduler[key] = Number(field(key).value);
    revision++;
    save.disabled = true;
    for (const key of keys) field(key).disabled = true;
    msg.textContent = tr('正在保存…', 'Saving…');
    try {
      const res = await fetch('/api/system/settings', {
        method: 'POST', headers: {'Content-Type': 'application/json'}, body: JSON.stringify({scheduler}),
      });
      const data = await res.json();
      if (!res.ok || data.error) throw new Error(data.error || `HTTP ${res.status}`);
      apply(data);
      msg.textContent = tr('调度设置已保存。', 'Scheduling settings saved.');
    } catch (err) {
      msg.textContent = tr('保存失败：', 'Save failed: ') + err.message;
    } finally {
      revision++;
      save.disabled = false;
      for (const key of keys) field(key).disabled = false;
    }
  };
  return function beginRefresh() {
    const request = ++revision;
    return data => { if (request === revision && !save.disabled) apply(data); };
  };
}

function mountImageSettings(settingsProject) {
  const box = document.createElement('div');
  box.className = 'settings-engine-box';
  box.innerHTML = `
    <div class="settings-sec-head">
      <h3><label id="imageProviderLabel" for="imageProviderSelect"></label></h3>
      <select id="imageProviderSelect" class="ng-select">
        <option value="agy">Antigravity (agy)</option>
        <option id="codexCliOption" value="codexcli">Codex CLI</option>
        <option value="banana">Banana (Google Flow)</option>
        <option id="agyFlowOption" value="agy-flow">agy → Flow (503)</option>
      </select>
    </div>
    <p id="codexCliHint" class="small-note" style="line-height:1.5" hidden></p>
    <div id="bananaOptions" hidden>
      <p id="bananaHint" class="small-note" style="line-height:1.5"></p>
      <label class="ng-field"><span id="bananaPathLabel"></span>
        <input id="bananaPathInput" class="ng-input" type="text" autocomplete="off">
      </label>
      <div style="display:flex;align-items:end;gap:8px;flex-wrap:wrap;margin-top:8px">
        <label class="ng-field"><span id="bananaResolutionLabel"></span>
          <select id="bananaResolutionSelect" class="ng-select"><option>1K</option><option>2K</option></select>
        </label>
        <label class="ng-field"><span id="bananaCreditsLabel"></span>
          <input id="bananaMaxCreditsInput" class="ng-input" type="number" min="0" max="100" step="1" value="0">
        </label>
        <button type="button" id="checkBananaBtn" class="ng-btn"></button>
      </div>
    </div>
    <div style="display:flex;align-items:center;gap:8px;margin-top:8px;flex-wrap:wrap">
      <button type="button" id="saveImageProviderBtn" class="ng-btn primary"></button>
      <span id="imageProviderMsg" class="small-note" role="status"></span>
    </div>`;
  settingsProject.before(box);
  const get = id => box.querySelector(`#${id}`);
  const provider = get('imageProviderSelect');
  const options = get('bananaOptions');
  const path = get('bananaPathInput');
  const resolution = get('bananaResolutionSelect');
  const credits = get('bananaMaxCreditsInput');
  const check = get('checkBananaBtn');
  const save = get('saveImageProviderBtn');
  const msg = get('imageProviderMsg');
  function translate() {
    get('imageProviderLabel').textContent = tr('生图来源', 'Image provider');
    get('codexCliOption').textContent = tr('Codex CLI（本机）', 'Codex CLI (local)');
    get('codexCliHint').textContent = tr(
      '使用本机 Codex CLI 的登录状态生图，无需 API Key。尚未登录？请在终端运行 codex login。',
      'Image generation uses your local Codex CLI sign-in. No API key is required. If you haven’t signed in, run codex login in a terminal.');
    get('bananaPathLabel').textContent = tr('Banana 目录或 EXE 路径（留空自动探测）', 'Banana folder or EXE path (leave blank to auto-detect)');
    get('bananaResolutionLabel').textContent = tr('分辨率', 'Resolution');
    get('bananaCreditsLabel').textContent = tr('Flow 每张报价上限（积分，0–100）', 'Max Flow quote per image (credits, 0–100)');
    get('agyFlowOption').textContent = tr('agy 优先 · 仅 503 时转 Flow', 'agy first · Flow on 503 only');
    get('bananaHint').textContent = tr(
      'Banana 直连 Google Flow。选 agy 优先时，仅在收到明确的生图 503 且本轮无产物时自动切换一次。启用任一 Flow 模式表示允许上传本次参考图和提示词，可能逐张计费。失败时不会回落到 agy。双击 EXE 登录后关闭专用浏览器。检测不生图，也不能确认登录是否有效。',
      'Banana connects to Google Flow. In agy-first mode, switch once only on explicit image HTTP 503 without output. Both Flow modes authorize sending references and prompts to Google and may incur per-image costs. There is no fallback to agy. Double-click the EXE to sign in, then close its browser. Checking does not generate images or verify sign-in.');
    check.textContent = tr('检测 Banana', 'Check Banana');
    save.textContent = tr('保存生图设置', 'Save image settings');
    msg.textContent = '';
  }
  translate();
  onLocaleChange(translate);

  let revision = 0;
  let busy = false;
  function updateOptions() {
    options.hidden = !['banana', 'agy-flow'].includes(provider.value);
    get('codexCliHint').hidden = provider.value !== 'codexcli';
    msg.textContent = '';
    revision++;
  }
  provider.onchange = updateOptions;
  path.oninput = credits.oninput = resolution.onchange = updateOptions;
  function apply(data) {
    provider.value = ['banana', 'agy-flow', 'codexcli'].includes(data.imageProvider) ? data.imageProvider : 'agy';
    path.value = data.bananaPath || '';
    resolution.value = data.bananaResolution === '2K' ? '2K' : '1K';
    credits.value = String(data.bananaMaxCredits ?? 0);
    updateOptions();
  }
  apply({});

  async function submit(probe) {
    const bananaMaxCredits = Number(credits.value);
    const codexOnly = !probe && provider.value === 'codexcli';
    if (!probe && !codexOnly && (!credits.value.trim() || !Number.isInteger(bananaMaxCredits) || bananaMaxCredits < 0 || bananaMaxCredits > 100)) {
      msg.textContent = tr('每张报价上限必须是 0 到 100 的整数。', 'Enter a whole number from 0 to 100 for the per-image limit.');
      return;
    }
    const body = codexOnly ? {imageProvider: provider.value} : {bananaPath: path.value.trim()};
    if (!probe && !codexOnly) Object.assign(body, {imageProvider: provider.value, bananaResolution: resolution.value, bananaMaxCredits});
    busy = true;
    revision++;
    const controls = [provider, path, resolution, credits, check, save];
    for (const control of controls) control.disabled = true;
    msg.textContent = probe ? tr('正在检测…', 'Checking…') : tr('正在保存…', 'Saving…');
    try {
      const res = await fetch(probe ? '/api/system/banana-status' : '/api/system/settings', {
        method: 'POST', headers: {'Content-Type': 'application/json'}, body: JSON.stringify(body),
      });
      const data = await res.json();
      if (!res.ok || data.error || (probe && !data.ok)) throw new Error(data.error || `HTTP ${res.status}`);
      if (probe) {
        path.value = data.bananaPath || body.bananaPath;
        msg.textContent = data.profileExists
          ? tr('已找到专用浏览器配置，登录状态未验证。', 'Browser profile found. Sign-in not verified.')
          : tr('未找到专用浏览器配置，请先双击 EXE 登录。', 'No browser profile found. Double-click the EXE to sign in first.');
      } else {
        apply({...body, ...data});
        msg.textContent = tr('生图设置已保存。', 'Image settings saved.');
      }
    } catch (err) {
      msg.textContent = (probe ? tr('检测失败：', 'Check failed: ') : tr('保存失败：', 'Save failed: ')) + err.message;
    } finally {
      busy = false;
      for (const control of controls) control.disabled = false;
    }
  }
  check.onclick = () => submit(true);
  save.onclick = () => submit(false);
  return function beginRefresh() {
    const request = ++revision;
    return data => { if (request === revision && !busy) apply(data); };
  };
}

export function initModAndSystemUI(hooks) {
  let modsState = {modsDir: '', mods: []};

  // --- 1. Mount Blender Path & App Update Controls inside #previewSettingsDialog ---
  const settingsDialog = document.querySelector('#previewSettingsDialog');
  const settingsProject = settingsDialog?.querySelector('.settings-project');
  if (settingsDialog && settingsProject) {
    const engineBox = document.createElement('div');
    engineBox.className = 'settings-engine-box';
    engineBox.innerHTML = `
      <div class="settings-sec-head">
        <h3>🔧 Blender 引擎路径（合并导出必需）</h3>
        <span id="blenderStatusTag" class="sys-tag warn">待配置</span>
      </div>
      <p class="small-note" style="margin:4px 0 8px;line-height:1.5">
        合并部件并导出 FBX / GLB / Blend 时需要调用本机安装的 Blender（推荐 Blender 4.2 ~ 5.2）。请选择 <code>blender.exe</code> 可执行文件路径：
      </p>
      <div class="blender-path-row">
        <input type="text" id="blenderPathInput" class="ng-input" placeholder="例如：C:\\Program Files\\Blender Foundation\\Blender 5.2\\blender.exe" autocomplete="off">
        <button type="button" id="browseBlenderBtn" class="ng-btn" hidden>📂 浏览…</button>
        <button type="button" id="saveBlenderBtn" class="ng-btn primary">校验并保存</button>
      </div>
      <div style="display:flex;align-items:center;gap:8px;margin-top:7px;flex-wrap:wrap">
        <button type="button" id="scanBlenderBtn" class="ng-btn">🔍 自动扫描本机常见安装路径</button>
        <span id="blenderSaveMsg" style="font-size:11.5px;color:#94a3b8"></span>
      </div>
      <div id="blenderScanCandidates" class="blender-scan-pills" hidden></div>

      <div id="desktopUpdateSection" class="settings-update-box" hidden>
        <div class="settings-sec-head" style="margin-top:14px">
          <h3>🚀 客户端版本与 GitHub 更新</h3>
          <span id="appVersionTag" class="sys-tag">v2.1.0</span>
        </div>
        <div style="display:flex;align-items:center;justify-content:space-between;gap:10px;margin-top:8px;flex-wrap:wrap">
          <span id="updateStatusText" style="font-size:12px;color:#cbd5e1">通过 GitHub Releases 获取最新客户端安装包与增量更新</span>
          <div style="display:flex;gap:6px">
            <button type="button" id="checkUpdateBtn" class="ng-btn primary">🔄 检查更新</button>
            <button type="button" id="installUpdateBtn" class="ng-btn emerald" hidden>⚡ 立即重启并安装新版本</button>
            <a href="https://github.com/MorphoDiana/MorphoGem/releases" target="_blank" rel="noopener noreferrer" class="ng-btn" style="text-decoration:none">GitHub Releases ↗</a>
          </div>
        </div>
      </div>
    `;
    settingsProject.before(engineBox);

    const pathInput = engineBox.querySelector('#blenderPathInput');
    const statusTag = engineBox.querySelector('#blenderStatusTag');
    const saveMsg = engineBox.querySelector('#blenderSaveMsg');
    const browseBtn = engineBox.querySelector('#browseBlenderBtn');
    const saveBtn = engineBox.querySelector('#saveBlenderBtn');
    const scanBtn = engineBox.querySelector('#scanBlenderBtn');
    const scanBox = engineBox.querySelector('#blenderScanCandidates');

    const desktopBridge = window.morphogemDesktop;
    if (desktopBridge?.chooseBlenderExe) {
      browseBtn.hidden = false;
      browseBtn.onclick = async () => {
        const chosen = await desktopBridge.chooseBlenderExe();
        if (chosen) {
          pathInput.value = chosen;
          await saveBlenderPath(chosen);
        }
      };
    }

    async function refreshSystemSettingsUI() {
      const applyImageSettings = beginImageRefresh();
      const applySchedulerSettings = beginSchedulerRefresh();
      try {
        const res = await fetch('/api/system/settings');
        if (!res.ok) return;
        const data = await res.json();
        applyImageSettings(data);
        applySchedulerSettings(data);
        pathInput.value = data.blenderPath || data.configuredRaw || '';
        if (data.blenderValid) {
          statusTag.className = 'sys-tag ok';
          statusTag.textContent = '✓ 已连接可用';
          saveMsg.textContent = '';
        } else {
          statusTag.className = 'sys-tag warn';
          statusTag.textContent = '⚠ 尚未配置';
        }
      } catch {
        // ignore
      }
    }

    async function saveBlenderPath(rawVal) {
      saveMsg.style.color = '#94a3b8';
      saveMsg.textContent = '正在校验路径…';
      try {
        const res = await fetch('/api/system/settings', {
          method: 'POST',
          headers: {'Content-Type': 'application/json'},
          body: JSON.stringify({blenderPath: rawVal.trim()}),
        });
        const data = await res.json();
        if (!res.ok) {
          statusTag.className = 'sys-tag warn';
          statusTag.textContent = '⚠ 路径无效';
          saveMsg.style.color = '#fca5a5';
          saveMsg.textContent = data.error || '路径无效';
          return;
        }
        pathInput.value = data.blenderPath || '';
        statusTag.className = data.blenderValid ? 'sys-tag ok' : 'sys-tag warn';
        statusTag.textContent = data.blenderValid ? '✓ 已连接可用' : '⚠ 尚未配置';
        saveMsg.style.color = '#86efac';
        saveMsg.textContent = data.blenderValid ? '✓ Blender 路径已保存并生效！' : '已清空 Blender 路径配置';
        desktopBridge?.notifyBlenderUpdated?.(data.blenderPath || '');
      } catch (e) {
        saveMsg.style.color = '#fca5a5';
        saveMsg.textContent = e.message;
      }
    }

    saveBtn.onclick = () => void saveBlenderPath(pathInput.value);
    pathInput.addEventListener('keydown', ev => {
      if (ev.key === 'Enter') {
        ev.preventDefault();
        void saveBlenderPath(pathInput.value);
      }
    });

    scanBtn.onclick = async () => {
      scanBox.hidden = false;
      scanBox.innerHTML = '<span style="font-size:11.5px;color:#94a3b8">正在扫描本机常见目录…</span>';
      try {
        const res = await fetch('/api/system/scan-blender');
        const {candidates = []} = await res.json();
        scanBox.replaceChildren();
        if (!candidates.length) {
          scanBox.innerHTML = '<span style="font-size:11.5px;color:#fbbf24">未在默认目录扫描到 Blender，请点击「浏览…」或手动粘贴你的 blender.exe 路径。</span>';
          return;
        }
        for (const cand of candidates) {
          const b = document.createElement('button');
          b.type = 'button';
          b.className = 'ng-pill';
          b.textContent = `采用：${cand}`;
          b.onclick = () => {
            pathInput.value = cand;
            void saveBlenderPath(cand);
          };
          scanBox.append(b);
        }
      } catch (e) {
        scanBox.textContent = e.message;
      }
    };

    // Desktop Auto-Update controls inside Settings
    if (desktopBridge?.getState) {
      const updSection = engineBox.querySelector('#desktopUpdateSection');
      const verTag = engineBox.querySelector('#appVersionTag');
      const updText = engineBox.querySelector('#updateStatusText');
      const chkBtn = engineBox.querySelector('#checkUpdateBtn');
      const instBtn = engineBox.querySelector('#installUpdateBtn');
      updSection.hidden = false;

      const syncUpdateUI = st => {
        if (!st) return;
        if (st.appVersion) verTag.textContent = `v${st.appVersion}`;
        const u = st.update || {};
        instBtn.hidden = u.status !== 'downloaded';
        chkBtn.disabled = u.status === 'checking' || u.status === 'downloading';
        if (u.status === 'checking') updText.textContent = '⏳ 正在向 GitHub Releases 检查最新版本…';
        else if (u.status === 'available') {
          updText.textContent = `🎉 发现新版本 v${u.version}！点击右侧按钮立即下载更新`;
          chkBtn.textContent = `⬇ 下载 v${u.version}`;
        } else if (u.status === 'downloading') {
          updText.textContent = `⬇ 正在下载新版本安装包 (${Math.round(u.percent || 0)}%)…`;
        } else if (u.status === 'downloaded') {
          updText.textContent = `✓ 新版本 v${u.version} 已下载就绪，点击右侧按钮重启即可自动升级（工程与 Mod 完整保留）`;
          chkBtn.hidden = true;
        } else if (u.status === 'up-to-date') {
          updText.textContent = `✓ 当前已是最新版本 (v${st.appVersion || '2.6.0-beta.1'})`;
          chkBtn.textContent = '🔄 重新检查';
        } else if (u.status === 'error') {
          updText.textContent = `⚠ ${u.message || '检查更新失败，可直接前往 GitHub Releases 查看'}`;
          chkBtn.textContent = '🔄 重试检查';
        }
      };

      chkBtn.onclick = () => {
        desktopBridge.getState().then(st => {
          if (st?.update?.status === 'available') desktopBridge.downloadUpdate?.();
          else desktopBridge.checkUpdates?.();
        });
      };
      instBtn.onclick = () => desktopBridge.quitAndInstallUpdate?.();
      desktopBridge.onState?.(st => {
        syncUpdateUI(st);
        if (st?.blenderPath && document.activeElement !== pathInput) {
          pathInput.value = st.blenderPath;
          statusTag.className = 'sys-tag ok';
          statusTag.textContent = '✓ 已连接可用';
        }
      });
      desktopBridge.getState().then(syncUpdateUI);
    }

    // --- 1b. Mount In-App agy CLI Configuration Box right before .settings-project ---
    const agyBox = document.createElement('div');
    agyBox.className = 'settings-engine-box settings-agy-box';
    agyBox.innerHTML = `
      <div class="settings-sec-head">
        <h3>🤖 Antigravity CLI (agy) 软件内执行引擎</h3>
        <span id="agyStatusTag" class="sys-tag warn">检测中…</span>
      </div>
      <p class="small-note" style="margin:4px 0 8px;line-height:1.5">
        所有拆图、多视图、白模、展 UV 上色与视觉打分均在软件内通过本机 <code>agy</code> CLI 分会话直连执行，无需外部 Agent 跨软件复制粘贴。
      </p>
      <div class="blender-path-row">
        <input type="text" id="agyPathInput" class="ng-input" placeholder="例如：%LOCALAPPDATA%\\agy\\bin\\agy.exe（留空则自动从 PATH 探测）" autocomplete="off">
        <button type="button" id="browseAgyBtn" class="ng-btn" hidden>📂 浏览…</button>
        <button type="button" id="saveAgyBtn" class="ng-btn primary">校验并保存</button>
      </div>
      <div style="display:flex;align-items:center;gap:8px;margin-top:7px;flex-wrap:wrap">
        <button type="button" id="scanAgyBtn" class="ng-btn">🔍 扫描 agy</button>
        <button type="button" id="agyRefreshBtn" class="ng-btn">↻ 刷新状态</button>
        <button type="button" id="agyLoginBtn" class="ng-btn cyan">🔑 agy login 登录授权</button>
        <span id="agySaveMsg" style="font-size:11.5px;color:#94a3b8"></span>
      </div>
      <div id="agyScanCandidates" class="blender-scan-pills" hidden></div>
      <div id="agyInstallHintBox" class="small-note" style="margin-top:8px;padding:7px 9px;background:rgba(15,23,42,.55);border:1px solid rgba(148,163,184,.2);border-radius:6px" hidden>
        未检测到本机 <code>agy</code> CLI？可在 PowerShell 运行：<code id="agyInstallCmdText" style="user-select:all">irm https://antigravity.google/cli/install.ps1 | iex</code>
      </div>
      <div style="display:grid;grid-template-columns:1fr 130px auto auto;gap:8px;align-items:end;margin-top:10px">
        <label class="ng-field">
          <span>全局默认模型 (--model)</span>
          <select id="agyModelSelect" class="ng-select" style="width:100%">
            <option value="">默认模型（跟随 agy CLI 配置）</option>
          </select>
        </label>
        <label class="ng-field">
          <span>全局推理深度 (--effort)</span>
          <select id="agyEffortSelect" class="ng-select" style="width:100%">
            <option value="">默认</option>
            <option value="low">low</option>
            <option value="medium">medium</option>
            <option value="high">high</option>
            <option value="xhigh">xhigh</option>
          </select>
        </label>
        <label style="display:flex;align-items:center;gap:6px;font-size:12px;color:#cbd5e1;padding-bottom:6px;cursor:pointer">
          <input type="checkbox" id="agyAutoApproveChk" checked>
          <span>全自动权限 (--yolo)</span>
        </label>
        <button type="button" id="agySavePrefsBtn" class="ng-btn emerald">保存策略</button>
      </div>
      <div style="display:grid;grid-template-columns:1fr 115px 1fr 115px;gap:8px;align-items:end;margin-top:9px;padding-top:9px;border-top:1px dashed rgba(148,163,184,.22)">
        <label class="ng-field">
          <span>🧠 主控会话模型（调度官）</span>
          <select id="agyMasterModelSelect" class="ng-select" style="width:100%"></select>
        </label>
        <label class="ng-field">
          <span>主会话推理</span>
          <select id="agyMasterEffortSelect" class="ng-select" style="width:100%">
            <option value="">跟随全局</option>
            <option value="low">low</option>
            <option value="medium">medium</option>
            <option value="high">high</option>
            <option value="xhigh">xhigh</option>
          </select>
        </label>
        <label class="ng-field">
          <span>⚙️ 派发子会话默认模型</span>
          <select id="agyWorkerModelSelect" class="ng-select" style="width:100%"></select>
        </label>
        <label class="ng-field">
          <span>子会话推理</span>
          <select id="agyWorkerEffortSelect" class="ng-select" style="width:100%">
            <option value="">跟随全局</option>
            <option value="low">low</option>
            <option value="medium">medium</option>
            <option value="high">high</option>
            <option value="xhigh">xhigh</option>
          </select>
        </label>
      </div>
      <div id="agyEffortHint" class="small-note" style="margin-top:6px;color:#93c5fd" hidden>
        ℹ 所选模型代号已自带推理深度后缀（如 <code>-low</code> / <code>-medium</code> / <code>-high</code> / <code>-xhigh</code>）或为固定推理预算模型，运行时会自动省略 <code>--effort</code> 以避免与 <code>--model</code> 冲突。
      </div>
      <details id="agyStageModelsDetails" style="margin-top:9px;background:rgba(15,23,42,.42);border:1px solid rgba(148,163,184,.18);border-radius:6px;padding:6px 9px">
        <summary style="cursor:pointer;font-size:12px;color:#93c5fd;font-weight:600">🎛 按 5 个专职子会话分别微调模型与推理深度（可选）</summary>
        <div id="agyStageModelsGrid" style="display:grid;grid-template-columns:130px 1fr 110px;gap:6px 8px;align-items:center;margin-top:8px">
          ${AGY_SESSION_STAGES.map(st => `
            <span style="font-size:11.5px;color:#e2e8f0">${st.icon} ${st.zh} (<code>${st.id}</code>)</span>
            <select class="ng-select" data-agy-stage-model="${st.id}" style="width:100%"></select>
            <select class="ng-select" data-agy-stage-effort="${st.id}" style="width:100%">
              <option value="">跟随子会话</option>
              <option value="low">low</option>
              <option value="medium">medium</option>
              <option value="high">high</option>
              <option value="xhigh">xhigh</option>
            </select>
          `).join('')}
        </div>
      </details>
      <div style="display:flex;gap:6px;align-items:center;margin-top:8px">
        <input type="text" id="agyCustomModelInput" class="ng-input" style="flex:1" placeholder="可选：手动补充模型代号（如 gemini-2.5-pro / claude-sonnet-4）" autocomplete="off">
        <button type="button" id="agyAddCustomModelBtn" class="ng-btn">+ 添加模型选项</button>
      </div>
    `;
    settingsProject.before(agyBox);

    const agyStatusTag = agyBox.querySelector('#agyStatusTag');
    const agyPathInput = agyBox.querySelector('#agyPathInput');
    const browseAgyBtn = agyBox.querySelector('#browseAgyBtn');
    const saveAgyBtn = agyBox.querySelector('#saveAgyBtn');
    const scanAgyBtn = agyBox.querySelector('#scanAgyBtn');
    const agyRefreshBtn = agyBox.querySelector('#agyRefreshBtn');
    const agyLoginBtn = agyBox.querySelector('#agyLoginBtn');
    const agySaveMsg = agyBox.querySelector('#agySaveMsg');
    const agyScanBox = agyBox.querySelector('#agyScanCandidates');
    const agyInstallBox = agyBox.querySelector('#agyInstallHintBox');
    const agyInstallCmdText = agyBox.querySelector('#agyInstallCmdText');
    const agyModelSelect = agyBox.querySelector('#agyModelSelect');
    const agyEffortSelect = agyBox.querySelector('#agyEffortSelect');
    const agyMasterModelSelect = agyBox.querySelector('#agyMasterModelSelect');
    const agyMasterEffortSelect = agyBox.querySelector('#agyMasterEffortSelect');
    const agyWorkerModelSelect = agyBox.querySelector('#agyWorkerModelSelect');
    const agyWorkerEffortSelect = agyBox.querySelector('#agyWorkerEffortSelect');
    const agyStageModelSelects = [...agyBox.querySelectorAll('[data-agy-stage-model]')];
    const agyStageEffortSelects = [...agyBox.querySelectorAll('[data-agy-stage-effort]')];
    const agyEffortHint = agyBox.querySelector('#agyEffortHint');
    const agyCustomModelInput = agyBox.querySelector('#agyCustomModelInput');
    const agyAddCustomModelBtn = agyBox.querySelector('#agyAddCustomModelBtn');
    const agyAutoApproveChk = agyBox.querySelector('#agyAutoApproveChk');
    const agySavePrefsBtn = agyBox.querySelector('#agySavePrefsBtn');
    let knownAgyModels = [];

    function modelDisallowsEffort(modelSlug) {
      const m = String(modelSlug || '').trim();
      if (!m) return false;
      return /(?:^|[-_:/])(none|minimal|low|medium|high|xhigh|max)$/i.test(m) ||
        /(?:^|[-_:/])orchestrator(?:[-_:/]|$)/i.test(m);
    }

    function syncAgyEffortLockStates() {
      const globalModel = String(agyModelSelect.value || '').trim();
      const masterModel = String(agyMasterModelSelect.value || '').trim() || globalModel;
      const workerModel = String(agyWorkerModelSelect.value || '').trim() || globalModel;
      let anyLocked = false;
      const applyLock = (selectEl, effModel) => {
        if (!selectEl) return;
        const locked = modelDisallowsEffort(effModel);
        selectEl.disabled = locked;
        selectEl.style.opacity = locked ? '0.55' : '';
        selectEl.title = locked
          ? `当前模型「${effModel}」已自带推理深度或固定推理预算，运行时将自动省略 --effort`
          : '';
        if (locked) anyLocked = true;
      };
      applyLock(agyEffortSelect, globalModel);
      applyLock(agyMasterEffortSelect, masterModel);
      applyLock(agyWorkerEffortSelect, workerModel);
      for (const effSel of agyStageEffortSelects) {
        const stId = effSel.dataset.agyStageEffort;
        const modSel = agyStageModelSelects.find(s => s.dataset.agyStageModel === stId);
        const effModel = String(modSel?.value || '').trim() || workerModel;
        applyLock(effSel, effModel);
      }
      if (agyEffortHint) agyEffortHint.hidden = !anyLocked;
    }

    for (const sel of [agyModelSelect, agyMasterModelSelect, agyWorkerModelSelect, ...agyStageModelSelects]) {
      sel?.addEventListener('change', syncAgyEffortLockStates);
    }

    function populateModelSelectEl(selectEl, models = [], selectedModel = '', defaultLabel = '默认') {
      if (!selectEl) return;
      const cur = selectedModel || '';
      selectEl.replaceChildren();
      const defOpt = document.createElement('option');
      defOpt.value = '';
      defOpt.textContent = defaultLabel;
      selectEl.append(defOpt);
      let matched = cur === '';
      for (const m of models) {
        const opt = document.createElement('option');
        opt.value = m.slug;
        opt.textContent = m.label && m.label !== m.slug ? `${m.slug} — ${m.label}` : m.slug;
        if (m.slug === cur) {
          opt.selected = true;
          matched = true;
        }
        selectEl.append(opt);
      }
      if (cur && !matched) {
        const customOpt = document.createElement('option');
        customOpt.value = cur;
        customOpt.textContent = cur;
        customOpt.selected = true;
        selectEl.append(customOpt);
      }
      selectEl.value = cur;
    }

    function mergeModelList(cliModels = [], extraSlugs = []) {
      const merged = [];
      const seen = new Set();
      for (const item of [...cliModels, ...knownAgyModels]) {
        const slug = String(item?.slug || item || '').trim();
        if (!slug || seen.has(slug)) continue;
        seen.add(slug);
        merged.push({slug, label: item?.label || slug});
      }
      for (const raw of extraSlugs) {
        const slug = String(raw || '').trim();
        if (!slug || seen.has(slug)) continue;
        seen.add(slug);
        merged.push({slug, label: slug});
      }
      knownAgyModels = merged;
      return merged;
    }

    function populateAllAgyModelSelects(cliModels = [], cfg = {}) {
      const stageModels = cfg.stageModels || {};
      const models = mergeModelList(cliModels, [
        cfg.model,
        cfg.masterModel,
        cfg.workerModel,
        ...Object.values(stageModels),
      ]);
      populateModelSelectEl(agyModelSelect, models, cfg.model || '', '默认模型（跟随 agy CLI 配置）');
      populateModelSelectEl(agyMasterModelSelect, models, cfg.masterModel || '', '跟随全局默认');
      populateModelSelectEl(agyWorkerModelSelect, models, cfg.workerModel || '', '跟随全局默认');
      for (const sel of agyStageModelSelects) {
        const stId = sel.dataset.agyStageModel;
        populateModelSelectEl(sel, models, stageModels[stId] || '', '跟随子会话默认');
      }
    }

    let agyRequest = 0;
    async function refreshAgySettingsUI(status = null) {
      const request = ++agyRequest;
      const previousInput = agyPathInput.value;
      agyStatusTag.className = 'sys-tag warn';
      agyStatusTag.textContent = '检测中…';
      agyInstallBox.hidden = true;
      try {
        let st = status;
        if (!st) {
          const res = await fetch('/api/agy/status', {cache: 'no-store'});
          if (!res.ok) throw Error(`HTTP ${res.status}`);
          st = await res.json();
        }
        if (request !== agyRequest) return;
        if (typeof st?.installed !== 'boolean') throw Error('无效的 agy 状态响应');
        window.dispatchEvent(new CustomEvent('morphogem-agy-settings-changed', {detail: {status: st}}));
        if (agyPathInput.value === previousInput) agyPathInput.value = st.configuredPath || st.agyPath || '';
        if (st.installCommand) agyInstallCmdText.textContent = st.installCommand;
        agyInstallBox.hidden = Boolean(st.installed);
        if (!st.installed) {
          agyStatusTag.className = 'sys-tag warn';
          agyStatusTag.textContent = st.configuredPath ? '⚠ agy 配置路径无效' : '⚠ 未检测到 agy';
        } else if (!st.authenticated) {
          agyStatusTag.className = 'sys-tag warn';
          agyStatusTag.textContent = `⚠ 待登录 ${st.version || ''}`.trim();
        } else {
          agyStatusTag.className = 'sys-tag ok';
          agyStatusTag.textContent = `✓ 已就绪 ${st.version || ''}`.trim();
        }
        populateAllAgyModelSelects(st.models || [], st);
        agyEffortSelect.value = st.effort || '';
        agyMasterEffortSelect.value = st.masterEffort || '';
        agyWorkerEffortSelect.value = st.workerEffort || '';
        for (const sel of agyStageEffortSelects) {
          const stId = sel.dataset.agyStageEffort;
          sel.value = st.stageEfforts?.[stId] || '';
        }
        syncAgyEffortLockStates();
        agyAutoApproveChk.checked = st.autoApprove !== false;
        if (st.authStatusMessage && st.installed && !st.authenticated) {
          agySaveMsg.style.color = '#fbbf24';
          agySaveMsg.textContent = st.authStatusMessage;
        }
        return st;
      } catch (err) {
        if (request !== agyRequest) return;
        agyStatusTag.className = 'sys-tag warn';
        agyStatusTag.textContent = '⚠ agy 检测失败';
        agySaveMsg.style.color = '#fca5a5';
        agySaveMsg.textContent = err?.message || String(err);
        window.dispatchEvent(new CustomEvent('morphogem-agy-settings-changed'));
      }
    }

    agyAddCustomModelBtn.onclick = () => {
      const slug = String(agyCustomModelInput.value || '').trim();
      if (!slug) return;
      const curCfg = {
        model: agyModelSelect.value,
        masterModel: agyMasterModelSelect.value,
        workerModel: agyWorkerModelSelect.value,
        stageModels: Object.fromEntries(agyStageModelSelects.map(s => [s.dataset.agyStageModel, s.value])),
      };
      mergeModelList([], [slug]);
      populateAllAgyModelSelects([], curCfg);
      agyCustomModelInput.value = '';
      agySaveMsg.style.color = '#93c5fd';
      agySaveMsg.textContent = `已添加模型选项「${slug}」，可在上方主/子会话下拉框选用并点击「保存策略」。`;
    };

    async function saveAgyPath(rawVal) {
      agySaveMsg.style.color = '#94a3b8';
      ++agyRequest;
      agySaveMsg.textContent = '正在校验 agy 路径…';
      try {
        const res = await fetch('/api/system/settings', {
          method: 'POST',
          headers: {'Content-Type': 'application/json'},
          body: JSON.stringify({agyCliPath: String(rawVal || '').trim()}),
        });
        const data = await res.json();
        if (!res.ok) {
          agySaveMsg.style.color = '#fca5a5';
          agySaveMsg.textContent = data.error || '路径无效';
          return;
        }
        agySaveMsg.style.color = '#86efac';
        agySaveMsg.textContent = data.agyConfiguredRaw ? '✓ agy CLI 路径已保存！' : '已清空自定义 agy 路径';
        const refreshed = refreshAgySettingsUI();
        desktopBridge?.notifyAgyUpdated?.(data.agyCliPath || '');
        await refreshed;
      } catch (err) {
        agySaveMsg.style.color = '#fca5a5';
        agySaveMsg.textContent = err?.message || String(err);
      }
    }

    if (desktopBridge?.chooseAgyExe) {
      browseAgyBtn.hidden = false;
      browseAgyBtn.onclick = async () => {
        const chosen = await desktopBridge.chooseAgyExe();
        if (chosen) {
          agyPathInput.value = chosen;
          await saveAgyPath(chosen);
        }
      };
    }

    saveAgyBtn.onclick = () => void saveAgyPath(agyPathInput.value);
    agyPathInput.addEventListener('keydown', ev => {
      if (ev.key === 'Enter') {
        ev.preventDefault();
        void saveAgyPath(agyPathInput.value);
      }
    });

    scanAgyBtn.onclick = async () => {
      agyScanBox.hidden = false;
      agyScanBox.innerHTML = '<span style="font-size:11.5px;color:#94a3b8">正在扫描本机 agy 可执行文件…</span>';
      try {
        const res = await fetch('/api/system/scan-agy');
        const {candidates = []} = await res.json();
        agyScanBox.replaceChildren();
        if (!candidates.length) {
          agyScanBox.innerHTML = '<span style="font-size:11.5px;color:#fbbf24">未自动扫到 agy CLI，请先安装或点击「浏览…」手动指定。</span>';
          return;
        }
        for (const cand of candidates) {
          const b = document.createElement('button');
          b.type = 'button';
          b.className = 'ng-pill';
          b.textContent = `采用：${cand}`;
          b.onclick = () => {
            agyPathInput.value = cand;
            void saveAgyPath(cand);
          };
          agyScanBox.append(b);
        }
      } catch (err) {
        agyScanBox.textContent = err?.message || String(err);
      }
    };

    agyRefreshBtn.onclick = async () => {
      agySaveMsg.style.color = '#94a3b8';
      agySaveMsg.textContent = '正在检测状态…';
      const st = await refreshAgySettingsUI();
      if (!st || (st.installed && !st.authenticated && st.authStatusMessage)) return;
      agySaveMsg.style.color = '#86efac';
      agySaveMsg.textContent = '✓ 状态已刷新';
    };

    agyLoginBtn.onclick = async () => {
      agySaveMsg.style.color = '#94a3b8';
      agySaveMsg.textContent = '正在唤起 agy login…';
      try {
        const request = ++agyRequest;
        const res = await fetch('/api/agy/login', {method: 'POST'});
        const data = await res.json();
        if (request !== agyRequest) return;
        if (data.status || res.ok) await refreshAgySettingsUI(data.status);
        if (!res.ok) {
          agySaveMsg.style.color = '#fca5a5';
          agySaveMsg.textContent = data.error || '登录触发失败';
          return;
        }
        agySaveMsg.style.color = data.alreadyAuthenticated ? '#86efac' : '#93c5fd';
        agySaveMsg.textContent = data.alreadyAuthenticated
          ? '✓ agy CLI 已通过认证！'
          : (data.message || '请在授权窗口完成登录后点击「刷新状态」');
      } catch (err) {
        agySaveMsg.style.color = '#fca5a5';
        agySaveMsg.textContent = err?.message || String(err);
      }
    };

    agySavePrefsBtn.onclick = async () => {
      agySaveMsg.style.color = '#94a3b8';
      agySaveMsg.textContent = '正在保存主/子会话模型与推理策略…';
      try {
        const agyStageModels = Object.fromEntries(agyStageModelSelects.map(s => [s.dataset.agyStageModel, s.value]));
        const agyStageEfforts = Object.fromEntries(agyStageEffortSelects.map(s => [s.dataset.agyStageEffort, s.value]));
        const res = await fetch('/api/system/settings', {
          method: 'POST',
          headers: {'Content-Type': 'application/json'},
          body: JSON.stringify({
            agyModel: agyModelSelect.value,
            agyEffort: agyEffortSelect.value,
            agyMasterModel: agyMasterModelSelect.value,
            agyMasterEffort: agyMasterEffortSelect.value,
            agyWorkerModel: agyWorkerModelSelect.value,
            agyWorkerEffort: agyWorkerEffortSelect.value,
            agyStageModels,
            agyStageEfforts,
            agyAutoApprove: agyAutoApproveChk.checked,
          }),
        });
        const data = await res.json();
        if (!res.ok) {
          agySaveMsg.style.color = '#fca5a5';
          agySaveMsg.textContent = data.error || '保存失败';
          return;
        }
        agySaveMsg.style.color = '#86efac';
        agySaveMsg.textContent = '✓ 主会话 / 子会话模型与推理策略已保存！';
        await refreshAgySettingsUI();
      } catch (err) {
        agySaveMsg.style.color = '#fca5a5';
        agySaveMsg.textContent = err?.message || String(err);
      }
    };

    const beginImageRefresh = mountImageSettings(settingsProject);
    const beginSchedulerRefresh = mountSchedulerSettings(settingsProject);
    function refreshSettings() {
      void refreshSystemSettingsUI();
      void refreshAgySettingsUI();
    }
    window.addEventListener('morphogem-refresh-settings', refreshSettings);
    document.querySelector('#previewSettings')?.addEventListener('click', refreshSettings);
    refreshSettings();
  }

  // --- 2. Build Full Mod Manager & Mod Packager Dialog ---
  const modDlg = document.createElement('dialog');
  modDlg.id = 'ngModsDialog';
  modDlg.className = 'ng-modal mod-studio-modal';
  modDlg.innerHTML = `
    <div class="dialog-top" style="margin-bottom:12px">
      <h2>🧩 MorphoGem 社区 Mod 扩展与打包工坊</h2>
      <button type="button" id="closeModsDlg" aria-label="关闭">×</button>
    </div>

    <div class="mod-tabs">
      <button type="button" class="mod-tab active" data-mod-tab="installed">📦 已安装 Mod 库 <span id="modInstalledCount">0</span></button>
      <button type="button" class="mod-tab" data-mod-tab="create">🛠️ 打包制作我的 Mod（分享分发）</button>
    </div>

    <!-- Tab 1: Installed Mods -->
    <div id="modTabInstalled" class="mod-tab-pane">
      <div class="mod-bar">
        <div style="display:flex;gap:6px;flex-wrap:wrap">
          <label class="ng-btn primary" style="cursor:pointer">
            📥 导入 .mgmod 扩展包
            <input type="file" id="importMgmodInput" accept=".mgmod,.zip" hidden>
          </label>
          <button type="button" id="openModsFolderBtn" class="ng-btn">📂 打开 Mods 文件夹</button>
          <button type="button" id="reloadModsBtn" class="ng-btn">🔄 热重载扫描</button>
        </div>
        <small id="modsFolderHint" style="color:#94a3b8;font-size:11px"></small>
      </div>
      <p style="margin:6px 0 10px;font-size:11.5px;color:#94a3b8">
        提示：你可以直接将好友分享的 <code>.mgmod</code> 文件拖入此窗口，或把 Mod 文件夹放进安装目录的 <code>Mods/</code> 目录后点「热重载扫描」；启用的 Mod 模版与专属节点会直接出现在画布模版框与 <code>Space</code> 搜索菜单中。
      </p>
      <div id="modCardsContainer" class="mod-cards-list"></div>
    </div>

    <!-- Tab 2: Create & Export Shareable .mgmod -->
    <form id="modTabCreate" class="mod-tab-pane" hidden>
      <div class="ng-row2" style="margin-bottom:10px">
        <label class="ng-field">
          <span>Mod 名称 *</span>
          <input type="text" id="modCreateName" class="ng-input" required maxlength="60" placeholder="例如：Q版盲盒手办拆件包 / 机甲战姬武装Mod">
        </label>
        <div class="ng-row2">
          <label class="ng-field">
            <span>作者署名 *</span>
            <input type="text" id="modCreateAuthor" class="ng-input" required maxlength="40" placeholder="例如：MorphoDiana">
          </label>
          <label class="ng-field">
            <span>版本号</span>
            <input type="text" id="modCreateVersion" class="ng-input" value="1.0.0" maxlength="20">
          </label>
        </div>
      </div>

      <div class="ng-row2" style="margin-bottom:10px">
        <label class="ng-field">
          <span>分类标签（逗号分隔）</span>
          <input type="text" id="modCreateTags" class="ng-input" maxlength="80" placeholder="例如：二次元, 翅膀武装, 高精拆件">
        </label>
        <label class="ng-field">
          <span>Mod 简介说明</span>
          <input type="text" id="modCreateDesc" class="ng-input" maxlength="200" placeholder="简述适用角色类型、推荐面数与包含的节点亮点">
        </label>
      </div>

      <div class="mod-pack-checks">
        <strong style="font-size:12px;color:#e2e8f0;display:block;margin-bottom:6px">📦 选择要打包进此 Mod 的画布内容：</strong>
        <label class="mod-chk-row">
          <input type="checkbox" id="modIncWholeGraph" checked>
          <span>包含当前画布的完整拓扑作为「Mod 整图蓝图模版」</span>
        </label>
        <label class="mod-chk-row">
          <input type="checkbox" id="modIncSelectedBranch" checked>
          <span id="modSelectedBranchLabel">包含当前画布选中的节点作为「Mod 专属节点 / 分支预设」（按 Space 可一键插入）</span>
        </label>
      </div>

      <label class="ng-field" style="margin:10px 0 14px">
        <span>✨ 专属 AI 拆图工艺规则（可选 · 启用该 Mod 时将自动注入给 AI Agent！）</span>
        <textarea id="modCreateRules" class="ng-input" rows="4" style="resize:vertical;font-family:inherit;line-height:1.5" placeholder="例如：1. 所有机甲装甲部件在侧面视图需交代 ≥8px 的外甲板厚与内衬卡槽；2. 羽翼能量光效部分与实体骨架分开保持干净闭合轮廓…"></textarea>
      </label>

      <div class="dialog-actions" style="justify-content:flex-end;gap:8px">
        <button type="button" id="modInstallLocalBtn" class="ng-btn violet">💾 直接安装到我的 Mods 库</button>
        <button type="submit" id="modExportFileBtn" class="ng-btn emerald">📦 打包导出 .mgmod 分享文件</button>
      </div>
    </form>
  `;
  document.body.append(modDlg);

  const closeBtn = modDlg.querySelector('#closeModsDlg');
  closeBtn.onclick = () => modDlg.close();

  const tabBtns = [...modDlg.querySelectorAll('.mod-tab')];
  const paneInstalled = modDlg.querySelector('#modTabInstalled');
  const paneCreate = modDlg.querySelector('#modTabCreate');

  function switchModTab(tabName) {
    for (const b of tabBtns) b.classList.toggle('active', b.dataset.modTab === tabName);
    paneInstalled.hidden = tabName !== 'installed';
    paneCreate.hidden = tabName !== 'create';
    if (tabName === 'create') {
      const savedAuthor = localStorage.getItem(AUTHOR_STORAGE_KEY) || '';
      const authorInp = modDlg.querySelector('#modCreateAuthor');
      if (!authorInp.value && savedAuthor) authorInp.value = savedAuthor;
      const selCount = hooks.getSelectedNodeIds?.()?.length || 0;
      const selChk = modDlg.querySelector('#modIncSelectedBranch');
      const selLbl = modDlg.querySelector('#modSelectedBranchLabel');
      selChk.disabled = selCount === 0;
      selChk.checked = selCount > 0;
      selLbl.textContent = selCount > 0
        ? `包含当前画布选中的 ${selCount} 个节点作为「Mod 专属分支预设」（按 Space 可直接刷出）`
        : '包含画布选中节点作为专属分支（当前未选中节点，可在画布框选后再勾选）';
    }
  }

  for (const b of tabBtns) {
    b.onclick = () => switchModTab(b.dataset.modTab);
  }

  async function refreshMods() {
    try {
      const res = await fetch('/api/mods');
      if (!res.ok) return modsState;
      modsState = await res.json();
      globalThis.__morphogemLoadedMods = modsState.mods || [];
      renderInstalledMods();
      hooks.onModsUpdated?.(modsState.mods || []);
    } catch {
      // ignore
    }
    return modsState;
  }

  function renderInstalledMods() {
    const listEl = modDlg.querySelector('#modCardsContainer');
    const countEl = modDlg.querySelector('#modInstalledCount');
    const dirHint = modDlg.querySelector('#modsFolderHint');
    const mods = modsState.mods || [];
    countEl.textContent = String(mods.length);
    dirHint.textContent = modsState.modsDir ? `Mods 路径: ${modsState.modsDir}` : '';

    const enabledCount = mods.filter(m => m.enabled).length;
    const toolbarBadge = document.querySelector('#ngModsBtnCount');
    if (toolbarBadge) toolbarBadge.textContent = String(enabledCount);

    listEl.replaceChildren();
    if (!mods.length) {
      listEl.innerHTML = '<div style="padding:24px;text-align:center;color:#64748b;font-size:12.5px">暂无已安装的 Mod 扩展包。点击上方「📥 导入 .mgmod 扩展包」或切换到右侧标签制作你的第一个 Mod！</div>';
      return;
    }

    for (const m of mods) {
      const card = document.createElement('div');
      card.className = 'mod-card' + (m.enabled ? ' enabled' : ' disabled');
      const tplCount = m.templates?.length || 0;
      const nodeCount = (m.customNodes?.length || 0) + (m.branches?.length || 0);
      const hasRules = Boolean(m.promptRules);

      card.innerHTML = `
        <div class="mod-card-top">
          <div class="mod-card-title-row">
            <strong class="mod-card-name"></strong>
            <span class="mod-ver-pill"></span>
            <span class="mod-src-pill ${m.source === 'builtin' ? 'builtin' : 'user'}">${m.source === 'builtin' ? '官方内置' : '本地安装'}</span>
            <span class="mod-author"></span>
          </div>
          <div class="mod-card-controls">
            <button type="button" class="ng-btn mod-exp-btn" title="将此 Mod 导出为单个 .mgmod 文件以便发给好友">📤 分享 .mgmod</button>
            ${m.source === 'user' ? '<button type="button" class="ng-btn danger mod-del-btn" title="卸载删除此 Mod">🗑</button>' : ''}
            <label class="mod-switch" title="启用或禁用此 Mod">
              <input type="checkbox" class="mod-enable-chk" ${m.enabled ? 'checked' : ''}>
              <span>${m.enabled ? '已启用' : '已禁用'}</span>
            </label>
          </div>
        </div>
        <p class="mod-card-desc"></p>
        <div class="mod-card-meta"></div>
      `;
      card.querySelector('.mod-card-name').textContent = m.name;
      card.querySelector('.mod-ver-pill').textContent = `v${m.version}`;
      card.querySelector('.mod-author').textContent = `by ${m.author}`;
      card.querySelector('.mod-card-desc').textContent = m.description || '作者未填写简介';

      const metaRow = card.querySelector('.mod-card-meta');
      if (tplCount) {
        const s = document.createElement('span');
        s.className = 'mod-stat-chip';
        s.textContent = `🗺️ 整图模板 ×${tplCount}`;
        metaRow.append(s);
        if (m.enabled && hooks.applyTemplate) {
          for (const tpl of m.templates) {
            const applyTplBtn = document.createElement('button');
            applyTplBtn.type = 'button';
            applyTplBtn.className = 'ng-btn primary';
            applyTplBtn.style.cssText = 'height:24px;min-height:24px;padding:0 8px;font-size:11px';
            applyTplBtn.textContent = `⚡ 套用「${tpl.name}」`;
            applyTplBtn.onclick = async () => {
              modDlg.close();
              await hooks.applyTemplate(tpl.id);
            };
            metaRow.append(applyTplBtn);
          }
        }
      }
      if (nodeCount) {
        const s = document.createElement('span');
        s.className = 'mod-stat-chip';
        s.textContent = `🧩 专属节点/分支 ×${nodeCount}`;
        metaRow.append(s);
      }
      if (hasRules) {
        const s = document.createElement('span');
        s.className = 'mod-stat-chip rules';
        s.textContent = '✨ 含 AI 拆图工艺规则';
        metaRow.append(s);
      }
      for (const tg of m.tags || []) {
        const s = document.createElement('span');
        s.className = 'mod-tag-chip';
        s.textContent = `#${tg}`;
        metaRow.append(s);
      }

      card.querySelector('.mod-enable-chk').onchange = async ev => {
        const enabled = ev.target.checked;
        const res = await fetch('/api/mods/toggle', {
          method: 'POST',
          headers: {'Content-Type': 'application/json'},
          body: JSON.stringify({id: m.id, enabled}),
        });
        if (res.ok) {
          modsState = await res.json();
          globalThis.__morphogemLoadedMods = modsState.mods || [];
          renderInstalledMods();
          hooks.onModsUpdated?.(modsState.mods || []);
          hooks.toast(enabled ? `✓ 已启用 Mod「${m.name}」` : `已禁用 Mod「${m.name}」`);
        }
      };

      card.querySelector('.mod-exp-btn').onclick = async () => {
        try {
          const res = await fetch(`/api/mods/export?id=${encodeURIComponent(m.id)}`);
          if (!res.ok) throw Error((await res.json()).error || '导出失败');
          const blob = await res.blob();
          hooks.download(blob, `${m.id}-v${m.version}.mgmod`);
          hooks.toast(`✓ 已导出分享包 ${m.id}-v${m.version}.mgmod`);
        } catch (e) {
          hooks.toast(e.message);
        }
      };

      const delBtn = card.querySelector('.mod-del-btn');
      if (delBtn) {
        delBtn.onclick = async () => {
          const ok = hooks.confirmDialog
            ? await hooks.confirmDialog('卸载 Mod 确认', `确定要从本地 Mods 目录卸载删除「${m.name}」吗？`)
            : true;
          if (!ok) return;
          const res = await fetch('/api/mods/delete', {
            method: 'POST',
            headers: {'Content-Type': 'application/json'},
            body: JSON.stringify({id: m.id}),
          });
          if (res.ok) {
            modsState = await res.json();
            globalThis.__morphogemLoadedMods = modsState.mods || [];
            renderInstalledMods();
            hooks.onModsUpdated?.(modsState.mods || []);
            hooks.toast(`已卸载 Mod「${m.name}」`);
          }
        };
      }

      listEl.append(card);
    }
  }

  async function importMgmodFile(file) {
    if (!file) return;
    try {
      const buf = await file.arrayBuffer();
      const res = await fetch('/api/mods/import', {
        method: 'POST',
        headers: {'Content-Type': 'application/octet-stream'},
        body: buf,
      });
      const data = await res.json();
      if (!res.ok) throw Error(data.error || '导入 .mgmod 失败');
      modsState = data;
      globalThis.__morphogemLoadedMods = modsState.mods || [];
      switchModTab('installed');
      renderInstalledMods();
      hooks.onModsUpdated?.(modsState.mods || []);
      hooks.toast(`✓ 成功导入并启用 Mod「${data.importedId}」！`);
    } catch (e) {
      hooks.toast(e.message);
    }
  }

  modDlg.querySelector('#importMgmodInput').onchange = ev => {
    const f = ev.target.files?.[0];
    ev.target.value = '';
    if (f) void importMgmodFile(f);
  };

  modDlg.ondragover = ev => { ev.preventDefault(); };
  modDlg.ondrop = ev => {
    const f = ev.dataTransfer?.files?.[0];
    if (f && /\.(mgmod|zip)$/i.test(f.name)) {
      ev.preventDefault();
      void importMgmodFile(f);
    }
  };

  modDlg.querySelector('#reloadModsBtn').onclick = async () => {
    await refreshMods();
    hooks.toast('✓ 已重新扫描本地 Mods 目录');
  };

  modDlg.querySelector('#openModsFolderBtn').onclick = async () => {
    if (window.morphogemDesktop?.openModsDir) {
      await window.morphogemDesktop.openModsDir();
    } else if (modsState.modsDir) {
      try {
        await navigator.clipboard.writeText(modsState.modsDir);
        hooks.toast(`已复制 Mods 目录路径：${modsState.modsDir}`);
      } catch {
        hooks.toast(`Mods 目录路径：${modsState.modsDir}`);
      }
    }
  };

  function collectCreatePayload() {
    const name = modDlg.querySelector('#modCreateName').value.trim();
    const author = modDlg.querySelector('#modCreateAuthor').value.trim() || 'MorphoGem 创作者';
    const version = modDlg.querySelector('#modCreateVersion').value.trim() || '1.0.0';
    const tags = modDlg.querySelector('#modCreateTags').value.split(/[,，]/).map(s => s.trim()).filter(Boolean);
    const description = modDlg.querySelector('#modCreateDesc').value.trim();
    const promptRules = modDlg.querySelector('#modCreateRules').value.trim();
    const incWhole = modDlg.querySelector('#modIncWholeGraph').checked;
    const incSel = modDlg.querySelector('#modIncSelectedBranch').checked;

    if (!name) throw Error('请填写 Mod 名称');
    try { localStorage.setItem(AUTHOR_STORAGE_KEY, author); } catch {}

    const g = ensureNodeGraph(hooks.getProject());
    const templates = [];
    const branches = [];

    if (incWhole) {
      const tpl = serializeGraphAsTemplate(g, {name: `${name} 整图模板`, description});
      templates.push(tpl);
    }
    const selIds = hooks.getSelectedNodeIds?.() || [];
    if (incSel && selIds.length > 0) {
      const br = extractBranchPreset(g, selIds, {
        name: `${name} 专属分支`,
        description,
        autoPair: true,
      });
      if (promptRules) {
        br.craftRules = [promptRules.split(/\r?\n/)[0].slice(0, 240)];
      }
      branches.push(br);
    }

    if (!templates.length && !branches.length && !promptRules) {
      throw Error('请至少勾选打包「整图模板」、「选中分支」或填写「专属 AI 拆图规则」中的一项');
    }

    return {name, author, version, tags, description, promptRules, templates, branches, customNodes: []};
  }

  modDlg.querySelector('#modInstallLocalBtn').onclick = async () => {
    try {
      const payload = collectCreatePayload();
      const res = await fetch('/api/mods/create', {
        method: 'POST',
        headers: {'Content-Type': 'application/json'},
        body: JSON.stringify({...payload, installLocal: true, downloadBlob: false}),
      });
      const data = await res.json();
      if (!res.ok) throw Error(data.error || '安装 Mod 失败');
      modsState = data;
      globalThis.__morphogemLoadedMods = modsState.mods || [];
      switchModTab('installed');
      renderInstalledMods();
      hooks.onModsUpdated?.(modsState.mods || []);
      hooks.toast(`✓ 已将「${payload.name}」安装到本地 Mods 库并启用！`);
    } catch (e) {
      hooks.toast(e.message);
    }
  };

  paneCreate.onsubmit = async ev => {
    ev.preventDefault();
    try {
      const payload = collectCreatePayload();
      const res = await fetch('/api/mods/create', {
        method: 'POST',
        headers: {'Content-Type': 'application/json'},
        body: JSON.stringify({...payload, installLocal: true, downloadBlob: true}),
      });
      if (!res.ok) {
        const err = await res.json().catch(() => ({}));
        throw Error(err.error || '打包 .mgmod 失败');
      }
      const blob = await res.blob();
      const safeFile = `${payload.name.replace(/[\\/:*?"<>|\s]+/g, '_')}-v${payload.version}.mgmod`;
      hooks.download(blob, safeFile);
      await refreshMods();
      switchModTab('installed');
      hooks.toast(`✓ 已导出可分享文件 ${safeFile}（并已同步装入你的本地 Mods 库）！`);
    } catch (e) {
      hooks.toast(e.message);
    }
  };

  void refreshMods();

  return {
    openDialog: (tab = 'installed') => {
      switchModTab(tab);
      void refreshMods();
      modDlg.showModal();
    },
    refreshMods,
    getMods: () => modsState.mods || [],
    importMgmodFile,
  };
}
