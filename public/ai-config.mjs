import {tr} from './i18n.mjs';

const protocols = {
  dialogue: ['openai', 'anthropic', 'gemini', 'ollama'],
  image: ['openai_image', 'gemini_image', 'mcp_image'],
  model3d: ['tripo', 'meshy', 'openai'],
  multimodal: ['openai', 'gemini', 'anthropic', 'ollama'],
};
const protocolNames = {
  openai: 'OpenAI / InferGate', anthropic: 'Anthropic Messages', gemini: 'Google Gemini', ollama: 'Ollama / LM Studio',
  openai_image: 'OpenAI Images', gemini_image: 'Gemini Image', mcp_image: 'MCP Image', tripo: 'Tripo3D', meshy: 'Meshy',
};

function canBind(cliId, provider) {
  const protocol = {antigravity: 'gemini', gemini: 'gemini', codex: 'openai', claude: 'anthropic'}[cliId];
  if (!protocol || provider.capability !== 'dialogue' || provider.protocol !== protocol || !provider.enabled || !provider.configured || provider.requiresKey === false) return false;
  const host = {gemini: 'generativelanguage.googleapis.com', openai: 'api.openai.com', anthropic: 'api.anthropic.com'}[protocol];
  try {
    const url = new URL(provider.baseUrl);
    return url.origin === `https://${host}` && !url.username && !url.password && !url.search && !url.hash
      && (/^\/(v1\/?)?$/.test(url.pathname) || (protocol === 'gemini' && /^\/v1beta\/?$/.test(url.pathname)));
  } catch {
    return false;
  }
}

function el(tag, text, className) {
  const node = document.createElement(tag);
  if (text != null) node.textContent = text;
  if (className) node.className = className;
  return node;
}

function button(text, onClick, style) {
  const node = el('button', text, style);
  node.type = 'button';
  node.onclick = onClick;
  return node;
}

function field(label, control, hint) {
  const node = el('label', null, 'aic-field');
  node.append(el('span', label), control);
  if (hint) node.append(el('small', hint));
  return node;
}

function input(value = '', placeholder = '', type = 'text') {
  const node = el('input');
  node.type = type;
  node.autocomplete = type === 'password' ? 'new-password' : 'off';
  node.spellcheck = false;
  node.value = value ?? '';
  node.placeholder = placeholder ?? '';
  return node;
}

function option(value, label) {
  const node = el('option', label);
  node.value = value;
  return node;
}

async function post(action, fields = {}) {
  const response = await fetch('/api/ai-config', {
    method: 'POST', headers: {'Content-Type': 'application/json'}, body: JSON.stringify({action, ...fields}),
  });
  const data = await response.json();
  if (!response.ok || data.error) throw new Error(data.error || `HTTP ${response.status}`);
  if (['save', 'delete', 'cli-save', 'cli-routes'].includes(action) ||
      action === 'track-config' && fields.op === 'save' || action === 'group-template' && fields.op === 'import') {
    window.dispatchEvent(new CustomEvent('morphogem-ai-config-changed'));
  }
  return data;
}

async function readProductionPolicy(imageSummary = false) {
  const cfg = await post('track-config', {op: 'get', ...(imageSummary && {imageSummary:true})});
  if (cfg.ok !== true || cfg.confirmEachStage !== undefined && typeof cfg.confirmEachStage !== 'boolean') {
    throw new Error(tr('无法读取阶段确认设置', 'Unable to read the stage confirmation setting'));
  }
  return cfg;
}

export async function readStageConfirmation() {
  return (await readProductionPolicy()).confirmEachStage === true;
}

export async function readProductionOptions() {
  const {confirmEachStage,imageSummary,maxCostMicros} = await readProductionPolicy(true);
  if (!imageSummary || typeof imageSummary.hasApi!=='boolean' || typeof imageSummary.hasCli!=='boolean' ||
      !['api','cli',null].includes(imageSummary.first)) {
    throw new Error(tr('无法读取生图顺序，请检查生图设置。','Unable to read image order. Check image settings.'));
  }
  return {confirmEachStage:confirmEachStage === true,imageSummary,maxCostMicros};
}

// Share only an in-flight UI check. Production and explicit rechecks still
// validate the complete launcher, vision pack and sandbox independently.
let pendingHealth;
export function openAiConfig(opts = {}) {
  if (document.querySelector('dialog.ai-config[open]')) return;
  const groups = {
    multimodal: tr('视觉与多模态（主控推荐）', 'Vision & multimodal (Master)'),
    dialogue: tr('智能对话与导演', 'Chat & direction'),
    image: tr('图像与四视图', 'Images & four views'),
    model3d: tr('3D 资产生成', '3D assets'),
  };
  const dialog = el('dialog', null, 'studio-dialog ai-config');
  const header = el('div', null, 'dialog-top');
  const title = tr('模型双轨接入 · 视觉与生产环境体检', 'Dual-Track Model Setup · Vision & 3D Health');
  dialog.setAttribute('aria-label', title);
  const close = button('×', () => dialog.close());
  close.setAttribute('aria-label', tr('关闭', 'Close'));
  header.append(el('h2', title), close);

  const tabs = el('div', null, 'aic-row');
  const heroHost = el('div', null, 'aic-dual-hero');
  const body = el('div', null, 'aic-body');
  const sidebar = el('div', null, 'aic-side');
  const editor = el('div', null, 'aic-editor');
  const status = el('div', null, 'aic-status');
  status.setAttribute('role', 'status');
  body.append(sidebar, editor);
  dialog.append(header, tabs, heroHost, body, status);
  const invalidateProfiles = () => { profilesChanged = true; };
  window.addEventListener('morphogem-agy-profile-saved', invalidateProfiles);
  dialog.onclose = () => {
    window.removeEventListener('morphogem-agy-profile-saved', invalidateProfiles);
    dialog.remove();
  };
  dialog.onkeydown = event => event.stopPropagation();
  document.body.append(dialog);
  dialog.showModal();

  let channels, cliData, trackCfg = null, prodHealth = null, lastProbe = null, mcpHost = null, issuedMcpSecret = null;
  let capability = 'dialogue';
  let activeTab = 'routes';
  let revision = 0, loadingChannels, loadingProfiles, profilesChanged = false;
  let checkingHealth = false, updateHealth, updateRoles;
  const routeTab = button(tr('双轨接入与路由', 'Dual-Track & Routing'), () => load('routes'));
  const channelTab = button(tr('API / 中转站渠道', 'API / Relay Channels'), () => load('channels'));
  const cliTab = button(tr('本机 CLI 配置', 'Local CLI Profiles'), () => load('cli'));
  tabs.append(routeTab, channelTab, cliTab);

  function notify(text = '', error = false) {
    status.textContent = text;
    status.classList.toggle('error', error);
  }

  async function run(task) {
    if (body.inert) return;
    tabs.inert = heroHost.inert = body.inert = true;
    notify(tr('处理中…', 'Working…'));
    try {
      const message = await task();
      if (message != null) notify(message);
    } catch (error) {
      notify(error.message, true);
    } finally {
      tabs.inert = heroHost.inert = body.inert = false;
    }
  }

  async function checkHealth(refresh) {
    if (checkingHealth || (!refresh && prodHealth)) return;
    checkingHealth = true;
    prodHealth = null;
    updateHealth?.();
    try {
      prodHealth = await (refresh ? post('production-health', {refresh: true}) :
        pendingHealth ??= post('production-health', {refresh: false}).finally(() => { pendingHealth = null; }));
    } catch {
      // Leave the local retry button available. A failed check never means ready.
    } finally {
      checkingHealth = false;
      if (dialog.open) updateHealth?.();
    }
  }

  async function fetchTrackSettings() {
    const [tc, mh] = await Promise.all([
      post('track-config', {op: 'get'}),
      fetch('/api/mcp-host').then(r => (r.ok ? r.json() : null)).catch(() => null),
    ]);
    return {trackCfg: tc, mcpHost: mh};
  }

  function checkRoles(profiles) {
    // Only patch the badges belonging to the same profile snapshot. Never
    // recreate inputs or overwrite a route saved while the hashes were read.
    void post('cli-list').then(result => {
      if (!dialog.open || cliData !== profiles) return;
      profiles.capabilities = result.capabilities;
      updateRoles?.();
    }).catch(() => {
      if (!dialog.open || cliData !== profiles) return;
      profiles.scanFailed = true;
      updateRoles?.();
    });
  }

  async function saveCli(action, fields) {
    cliData = await post(action, {...fields, summary: true});
    updateRoles?.();
    checkRoles(cliData);
  }

  async function saveTrack(fields) {
    const previous = trackCfg;
    trackCfg = await post('track-config', fields);
    const routes = cfg => JSON.stringify([cfg?.masterRoute, cfg?.workerRoute]);
    if (routes(trackCfg) !== routes(previous)) {
      // A different model on the same binary also needs its own evidence.
      cliData = {...cliData, capabilities: null};
      updateRoles?.();
      checkRoles(cliData);
    }
  }

  async function callMcpHost(payload) {
    const res = await fetch('/api/mcp-host', {
      method: 'POST',
      headers: {'Content-Type': 'application/json'},
      body: JSON.stringify(payload),
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok || data?.ok === false || data?.error) {
      throw new Error(data?.error?.message || data?.error?.code || (typeof data?.error === 'string' ? data.error : `HTTP ${res.status}`));
    }
    return data;
  }

  async function load(tab) {
    const token = ++revision;
    activeTab = tab;
    channelTab.setAttribute('aria-pressed', String(tab === 'channels'));
    cliTab.setAttribute('aria-pressed', String(tab === 'cli'));
    routeTab.setAttribute('aria-pressed', String(tab === 'routes'));
    sidebar.replaceChildren();
    editor.replaceChildren();
    heroHost.replaceChildren();
    heroHost.hidden = true;
    updateRoles = updateHealth = null;
    notify(tr('正在读取设置…', 'Loading settings…'));
    try {
      const [providers, profiles, settings] = await Promise.all([
        channels ?? (loadingChannels ??= post('list').finally(() => { loadingChannels = null; })),
        tab === 'channels' ? null : (profilesChanged ? null : cliData) ??
          (loadingProfiles ??= post('cli-list', {summary:true}).finally(() => { loadingProfiles = null; })),
        tab === 'routes' ? fetchTrackSettings() : null,
      ]);
      if (token !== revision || !dialog.open) return;
      channels = providers;
      if (profiles && profiles !== cliData) {
        profilesChanged = false;
        cliData = profiles;
        checkRoles(profiles);
      }
      notify();
      if (tab === 'routes') {
        ({trackCfg, mcpHost} = settings);
        void checkHealth(false);
        heroHost.hidden = false;
        renderDualTrackHero();
        renderRoutes();
      } else if (tab === 'cli') renderCli(cliData.activeCli);
      else renderChannels();
    } catch (error) {
      if (token === revision && dialog.open) notify(error.message, true);
    }
  }

  function resolveCliRoleEntry(cid, info, role) {
    if (!cliData.capabilities && info?.detectedPath) return {status: cliData.scanFailed
      ? tr('读取失败，请重新打开', 'Check failed, reopen to retry') : tr('检查中…', 'Checking…')};
    const capMap = cliData?.capabilities?.[cid] || info?.capabilities || null;
    const raw = capMap?.[role] ?? info?.roleStatus?.[role] ?? null;
    if (raw && typeof raw === 'object') {
      return {status: raw.status || (raw.enabled ? 'enabled' : 'untested'), reason: raw.reason || ''};
    }
    return {status: typeof raw === 'string' ? raw : '', reason: info?.disabledReason || ''};
  }

  function renderHealth(hHead, hPills, recheckBtn) {
    recheckBtn.disabled = checkingHealth;
    const prodOk = prodHealth?.productionReady === true;
    hHead.replaceChildren(
      el('strong', tr('🔧 3D 生产环境体检与阶段确认', '🔧 3D Production Health & Stage Confirmation')),
      el(
        'span',
        prodHealth == null
          ? checkingHealth ? tr('正在后台体检…', 'Checking in background…') : tr('体检未完成', 'Check incomplete')
          : prodOk
            ? tr('3D 生产就绪 ✓', '3D Production Ready ✓')
            : tr('仅开放对话与 BOM 规划（缺生产依赖）', 'Planning Ready · 3D Blocked'),
        `aic-pill ${prodOk ? 'ok' : 'warn'}`
      )
    );

    hPills.replaceChildren();
    if (prodHealth) {
      hPills.append(
        el('span', `Blender: ${prodHealth.blenderFound ? '✓' : '✗'}`, `aic-pill ${prodHealth.blenderFound ? 'ok' : 'warn'}`),
        el('span', `Python ABI: ${prodHealth.pythonAbi || '—'}`, 'aic-pill'),
        el('span', `${tr('私有视觉包', 'Private Vision Pack')}: ${prodHealth.visionPackOk ? '✓' : '✗'}`, `aic-pill ${prodHealth.visionPackOk ? 'ok' : 'warn'}`),
        el('span', `${tr('透明色块小样', 'RGBA Sample')}: ${prodHealth.samplePassed ? '✓' : '✗'}`, `aic-pill ${prodHealth.samplePassed ? 'ok' : 'warn'}`),
        el('span', `${tr('执行隔离', 'Isolation')}: ${prodHealth.isolationLevel || 'unavailable'}`, 'aic-pill')
      );
      if (Array.isArray(prodHealth.missingItems) && prodHealth.missingItems.length) {
        hPills.append(el('small', `${tr('待补齐项（不影响 API 对话与拆件规划）', 'Missing for 3D production (API chat & BOM planning unaffected)')}: ${prodHealth.missingItems.join('；')}`));
      }
    } else if (!checkingHealth) {
      hPills.append(el('small', tr('点击右侧「重新体检」验证 Blender 自带 Python ABI、私有视觉包哈希、嵌套补色小样与沙箱隔离等级。', 'Click Recheck to verify Blender Python ABI, private vision pack SHA-256, nested coloring sample, and sandbox level.')));
    }
  }

  function renderDualTrackHero() {
    heroHost.replaceChildren();
    const curTrack = trackCfg?.defaultTrack || (channels?.activeLlm && !cliData?.routes ? 'api' : 'cli');

    const cardsGrid = el('div', null, 'aic-track-cards');

    // --- Card 1: Recommended API / Relay Built-in Engine (pi) ---
    const apiCard = el('section', null, `aic-track-card ${curTrack === 'api' ? 'active' : ''}`.trim());
    const apiHead = el('div', null, 'aic-track-head');
    apiHead.append(
      el('strong', tr('✨ 推荐（美术开箱即用）：API / 中转站直连（内置引擎）', '✨ Recommended: API / Relay Direct (Built-in Engine)')),
      el('span', tr('零外部依赖', 'Zero External Deps'), 'aic-pill ok')
    );
    apiCard.append(
      apiHead,
      el('small', tr('无需安装命令行或 Python。直接选择公司中转站（如 InferGate）或视觉 API 渠道即可对话、看图并生成拆件清单。', 'No external CLI or Python required. Pick your studio relay (e.g. InferGate) or vision API to chat, inspect concept art, and plan BOM breakdowns.'))
    );

    const apiProviders = (channels?.providers || []).filter(p => ['multimodal', 'dialogue'].includes(p.capability));
    const readyApi = apiProviders.filter(p => p.enabled && p.configured);
    const imgProviders = (channels?.providers || []).filter(p => p.capability === 'image' && p.enabled && p.configured);

    const apiSel = el('select');
    if (!readyApi.length) {
      apiSel.append(option('', tr('（尚未启用对话/视觉 API 渠道，点击前往配置）', '(No enabled API channel yet — configure in API tab)')));
    } else {
      for (const p of readyApi) {
        apiSel.append(option(p.id, `${p.name} · ${p.model} (${p.capability === 'multimodal' ? tr('多模态', 'Vision') : tr('文本', 'Text')})`));
      }
      const prefId = trackCfg?.masterRoute?.track === 'api' ? trackCfg.masterRoute.id : (readyApi.find(p => p.capability === 'multimodal')?.id || channels.activeLlm || readyApi[0].id);
      if (prefId) apiSel.value = prefId;
    }

    const imgSel = el('select');
    imgSel.append(option('', tr('默认自动生图路由', 'Default image failover order')));
    for (const ip of imgProviders) imgSel.append(option(`api:${ip.id}`, `${ip.name} · ${ip.model}`));
    if (cliData?.images?.[0] && [...imgSel.options].some(o => o.value === cliData.images[0])) {
      imgSel.value = cliData.images[0];
    }

    const probeBadges = el('div', null, 'aic-probe-badges');
    const renderProbeResult = p => {
      probeBadges.replaceChildren();
      if (!p) return;
      const badge = (lbl, ok) => el('span', `${lbl} ${ok ? '✓' : '✗'}`, `aic-pill ${ok ? 'ok' : 'warn'}`);
      probeBadges.append(
        badge(tr('对话', 'Chat'), p.dialogue),
        badge(tr('工具', 'Tools'), p.tools),
        badge(tr('视觉', 'Vision'), p.vision)
      );
      if (p.reason) probeBadges.append(el('small', p.reason));
    };
    if (lastProbe?.track === 'api') renderProbeResult(lastProbe);

    const apiBtnRow = el('div', null, 'aic-row');
    const useApiBtn = button(
      curTrack === 'api' ? tr('✓ 当前已启用内置 API 轨', '✓ API Track Active') : tr('启用内置 API 轨', 'Use Built-in API Track'),
      () => run(async () => {
        if (!apiSel.value) {
          capability = 'multimodal';
          load('channels');
          return tr('请先保存并启用一个视觉/对话 API 渠道', 'Save and enable a Vision/Dialogue API channel first');
        }
        await saveTrack({
          op: 'save',
          defaultTrack: 'api',
          masterRoute: {track: 'api', id: apiSel.value},
          confirmBeforeProduction: false,
          confirmEachStage: trackCfg?.confirmEachStage === true,
          maxCostMicros: trackCfg?.maxCostMicros ?? null,
        });
        if (imgSel.value) {
          await saveCli('cli-routes', {
            master: cliData?.routes?.master || {id: cliData?.activeCli || 'antigravity', model: ''},
            worker: cliData?.routes?.worker || null,
            images: [imgSel.value, ...(cliData?.images || []).filter(k => k !== imgSel.value)],
          });
        }
        renderDualTrackHero();
        return tr('✓ 已切换为内置 API / 中转站直连引擎', '✓ Switched to built-in API / Relay engine');
      }),
      curTrack === 'api' ? 'primary' : ''
    );
    const probeApiBtn = button(tr('👁 连接与视觉能力体检', '👁 Connection & Vision Probe'), () => run(async () => {
      if (!apiSel.value) throw new Error(tr('请先选择已配置的 API 渠道', 'Select an enabled API channel first'));
      const res = await post('vision-probe', {track: 'api', providerId: apiSel.value});
      lastProbe = {...res, track: 'api'};
      renderProbeResult(lastProbe);
      return res.vision
        ? tr('✓ 合成图挑战通过：对话 ✓ / 工具 ✓ / 视觉 ✓', '✓ Synthetic image challenge passed: Chat ✓ / Tools ✓ / Vision ✓')
        : tr(`体检完成：${res.reason || '该渠道未通过同轮图文工具验证'}`, `Probe finished: ${res.reason || 'Vision/tool check incomplete'}`);
    }));
    const jumpChannelsBtn = button(tr('管理渠道…', 'Manage Channels…'), () => {
      capability = 'multimodal';
      load('channels');
    });
    apiBtnRow.append(useApiBtn, probeApiBtn, jumpChannelsBtn);

    const apiFields = el('div', null, 'aic-pair');
    apiFields.append(
      field(tr('对话 / 视觉模型渠道', 'Chat / Vision API Channel'), apiSel),
      field(tr('生图渠道', 'Image Generation Channel'), imgSel)
    );
    apiCard.append(apiFields, probeBadges, apiBtnRow);

    // --- Card 2: Advanced Local Subscription CLI (Track B) ---
    const cliCard = el('section', null, `aic-track-card ${curTrack === 'cli' ? 'active' : ''}`.trim());
    const cliHead = el('div', null, 'aic-track-head');
    cliHead.append(
      el('strong', tr('🛠 高级（订阅与开发者）：本机 CLI 接入', '🛠 Advanced (Subscription & Dev): Local CLI')),
      el('span', tr('保留原生登录 · 私有 MCP 隔离', 'Native Login · Private MCP'), 'aic-pill')
    );
    cliCard.append(
      cliHead,
      el('small', tr('支持 Antigravity (agy)、Codex、Claude Code、Gemini CLI 与 DeepSeek Harness (dsh)。按角色自动封禁通用文件与 Shell 工具。', 'Supports agy, Codex, Claude Code, Gemini CLI, and DeepSeek Harness (dsh) with per-role tool sandboxing and private stdio MCP.'))
    );

    const supportedClis = ['antigravity', 'codex', 'claude', 'gemini', 'dsh'];
    const cliMatrix = el('div', null, 'aic-cli-matrix');
    updateRoles = () => {
      cliMatrix.replaceChildren();
      for (const cid of supportedClis) {
        const info = (cliData?.clis || []).find(c => c.id === cid);
        const label = info?.label || ({dsh: 'DeepSeek Harness (dsh)'}[cid] || cid);
        const detected = Boolean(info?.detectedPath);
        const roleEntry = resolveCliRoleEntry(cid, info, 'scheduler');
        const capState = roleEntry.status || (detected ? 'untested' : 'disabled');
        const stateTxt = !cliData.capabilities && detected ? capState : capState === 'enabled'
          ? tr('已验可用 ✓', 'Verified ✓')
          : detected && capState !== 'disabled'
            ? tr('待握手实测', 'Untested')
            : detected
              ? tr('已禁用', 'Disabled')
              : tr('未安装', 'Not found');
        const reasonTxt = roleEntry.reason ? ` (${roleEntry.reason})` : '';
        const chip = el('span', `${label}: ${stateTxt}${reasonTxt}`, `aic-pill ${capState === 'enabled' ? 'ok' : detected && capState !== 'disabled' ? '' : 'warn'}`);
        cliMatrix.append(chip);
      }
    };
    updateRoles();
    const cliBtnRow = el('div', null, 'aic-row');
    const useCliBtn = button(
      curTrack === 'cli' ? tr('✓ 当前已启用本机 CLI 轨', '✓ Local CLI Track Active') : tr('切换为本机 CLI 轨', 'Use Local CLI Track'),
      () => run(async () => {
        const activeId = cliData?.routes?.master?.id || cliData?.activeCli || 'antigravity';
        await saveTrack({
          op: 'save',
          defaultTrack: 'cli',
          masterRoute: {track: 'cli', id: activeId},
          confirmBeforeProduction: false,
          confirmEachStage: trackCfg?.confirmEachStage === true,
          maxCostMicros: trackCfg?.maxCostMicros ?? null,
        });
        renderDualTrackHero();
        return tr('✓ 已切换为本机订阅 CLI 轨道', '✓ Switched to Local CLI track');
      }),
      curTrack === 'cli' ? 'primary' : ''
    );
    const probeCliRoutesBtn = button(tr('🔌 一键实测主/子 CLI 握手与视觉', '🔌 Probe Master/Worker CLI & Vision'), () => run(async () => {
      const res = await post('vision-probe', {track: 'cli', probeRoutes: true});
      cliData = await post('cli-list');
      ({trackCfg, mcpHost} = await fetchTrackSettings());
      renderDualTrackHero();
      if (activeTab === 'routes') {
        sidebar.replaceChildren();
        editor.replaceChildren();
        renderRoutes();
      }
      window.dispatchEvent?.(new CustomEvent('morphogem-ai-config-changed'));
      const mInfo = res.routeCapabilities?.master;
      const wInfo = res.routeCapabilities?.worker;
      const pairTxt = mInfo ? `${mInfo.cliId}/${mInfo.model}${wInfo && wInfo.model !== mInfo.model ? ` + ${wInfo.cliId}/${wInfo.model}` : ''}` : (res.model || '');
      return res.vision && res.tools && res.dialogue
        ? tr(`✓ 四角色私有 MCP 握手与看图体检全部通过（${pairTxt}）`, `✓ 4-role private MCP & vision probe passed (${pairTxt})`)
        : tr(`⚠ CLI 体检未全部通过：${res.detail || res.reason || 'disabled'}`, `⚠ CLI probe incomplete: ${res.detail || res.reason || 'disabled'}`);
    }));
    const configCliBtn = button(tr('配置 CLI 路径与登录…', 'CLI Paths & Login…'), () => load('cli'));
    cliBtnRow.append(useCliBtn, probeCliRoutesBtn, configCliBtn);
    cliCard.append(cliMatrix, cliBtnRow);

    cardsGrid.append(apiCard, cliCard);
    heroHost.append(cardsGrid);

    // --- 3D Production Environment Health & Confirmation Policy ---
    const healthBox = el('section', null, 'aic-health-box');
    const hHead = el('div', null, 'aic-track-head');
    const hPills = el('div', null, 'aic-probe-badges');
    healthBox.append(hHead);
    updateHealth = () => renderHealth(hHead, hPills, recheckBtn);

    const policyRow = el('div', null, 'aic-row');
    const confirmChk = input('', '', 'checkbox');
    confirmChk.checked = trackCfg?.confirmEachStage === true;
    const feeInput = input(
      Number.isFinite(trackCfg?.maxCostMicros) ? String((trackCfg.maxCostMicros / 1_000_000).toFixed(2)) : '',
      tr('单次费用上限 USD（选填）', 'Max fee USD (optional)')
    );
    feeInput.style.width = '155px';

    const savePolicyBtn = button(tr('保存门禁策略', 'Save Gate Policy'), () => run(async () => {
      const usd = Number(feeInput.value.trim());
      const maxCostMicros = feeInput.value.trim() && Number.isFinite(usd) && usd >= 0 ? Math.round(usd * 1_000_000) : null;
      await saveTrack({
        op: 'save',
        defaultTrack: trackCfg?.defaultTrack || curTrack,
        masterRoute: trackCfg?.masterRoute || null,
        workerRoute: trackCfg?.workerRoute || null,
        confirmBeforeProduction: false,
        confirmEachStage: confirmChk.checked,
        maxCostMicros,
      });
      return tr('✓ 阶段确认与费用上限已保存', '✓ Stage confirmation and fee cap saved');
    }));
    const recheckBtn = button(tr('🔍 重新体检 3D 环境', '🔍 Recheck 3D Health'), () => checkHealth(true));
    updateHealth();

    const reviewField = field(tr('每阶段确认', 'Confirm each stage'), confirmChk);
    reviewField.title = tr(
      '勾选后，新建模任务需要你确认拆件方案、各阶段审核结果和最终交付。绑定、表情和动作主控也会在调用模型前请你确认。',
      'Enable this to approve the parts plan, each reviewed stage and final delivery for new builds. Rig, Expression and Motion will also ask before calling the model.'
    );
    confirmChk.setAttribute('aria-description', reviewField.title);
    policyRow.append(
      reviewField,
      el('small', tr('默认在预算内自动推进', 'Auto-advance within budget by default')),
      feeInput,
      savePolicyBtn,
      recheckBtn
    );
    healthBox.append(hPills, policyRow);
    heroHost.append(healthBox);

    // --- Collapsible Heterogeneous Routing & Redacted Project-Group Template Export/Import ---
    const advDetails = el('details', null, 'aic-adv-details');
    advDetails.append(el('summary', tr('🎛 高级分配：主控与建模 Worker 异构组合 & 脱敏项目组配置模板导入/导出', '🎛 Advanced: Heterogeneous Master/Worker Routing & Redacted Group Config Template')));
    const advBody = el('div', null, 'aic-adv-body');

    const routeChoices = [];
    for (const p of readyApi) routeChoices.push({val: `api:${p.id}`, label: `API · ${p.name} (${p.model})`});
    for (const c of (cliData?.clis || []).filter(x => x.detectedPath)) routeChoices.push({val: `cli:${c.id}`, label: `CLI · ${c.label}`});

    const masterHeteroSel = el('select');
    const workerHeteroSel = el('select');
    workerHeteroSel.append(option('', tr('跟随主控轨道', 'Follow Master')));
    for (const rc of routeChoices) {
      masterHeteroSel.append(option(rc.val, rc.label));
      workerHeteroSel.append(option(rc.val, rc.label));
    }
    if (trackCfg?.masterRoute) masterHeteroSel.value = `${trackCfg.masterRoute.track}:${trackCfg.masterRoute.id}`;
    if (trackCfg?.workerRoute) workerHeteroSel.value = `${trackCfg.workerRoute.track}:${trackCfg.workerRoute.id}`;

    const heteroPair = el('div', null, 'aic-pair');
    heteroPair.append(
      field(tr('主控调度（推荐高视觉中转站模型）', 'Master Scheduler (High-Vision Model)'), masterHeteroSel),
      field(tr('重型建模 Worker（可异构分配强编程 CLI/模型）', 'Builder Worker (Coding CLI / Model)'), workerHeteroSel)
    );

    const parseRouteVal = raw => {
      if (!raw || !raw.includes(':')) return null;
      const idx = raw.indexOf(':');
      return {track: raw.slice(0, idx), id: raw.slice(idx + 1)};
    };

    const advActions = el('div', null, 'aic-row');
    advActions.append(
      button(tr('保存异构分配', 'Save Heterogeneous Routes'), () => run(async () => {
        const mRoute = parseRouteVal(masterHeteroSel.value);
        const wRoute = parseRouteVal(workerHeteroSel.value);
        await saveTrack({
          op: 'save',
          defaultTrack: mRoute?.track || curTrack,
          masterRoute: mRoute,
          workerRoute: wRoute,
          confirmBeforeProduction: false,
          confirmEachStage: confirmChk.checked,
        });
        renderDualTrackHero();
        return tr('✓ 主控与 Worker 异构分配已保存', '✓ Heterogeneous Master/Worker routing saved');
      })),
      button(tr('📤 导出脱敏项目组配置模板 (.json)', '📤 Export Redacted Group Template'), () => run(async () => {
        const res = await post('group-template', {op: 'export'});
        const blob = new Blob([JSON.stringify(res.template || res, null, 2)], {type: 'application/json;charset=utf-8'});
        const url = URL.createObjectURL(blob);
        const a = el('a');
        a.href = url;
        a.download = 'morphogem-group-ai-template.json';
        document.body.append(a);
        a.click();
        a.remove();
        setTimeout(() => URL.revokeObjectURL(url), 3000);
        return tr('✓ 已导出脱敏项目组模板（不含任何个人 API Key）', '✓ Exported redacted group template (zero personal API keys)');
      })),
      button(tr('📥 导入项目组配置模板…', '📥 Import Group Template…'), () => {
        const fileIn = el('input');
        fileIn.type = 'file';
        fileIn.accept = '.json,application/json';
        fileIn.onchange = () => {
          const f = fileIn.files?.[0];
          if (!f) return;
          run(async () => {
            const txt = await f.text();
            const tpl = JSON.parse(txt);
            await post('group-template', {op: 'import', template: tpl});
            channels = await post('list');
            cliData = await post('cli-list');
            ({trackCfg, mcpHost} = await fetchTrackSettings());
            renderDualTrackHero();
            return tr('✓ 已导入项目组模板，请在「API 渠道」填入个人密钥后使用', '✓ Imported group template; enter your personal API key in API Channels');
          });
        };
        fileIn.click();
      })
    );
    advBody.append(heteroPair, advActions);
    advDetails.append(advBody);
    heroHost.append(advDetails);

    // --- P3 Optional External Loopback morphogem-mcp (Default OFF · 127.0.0.1 · 10 Master Actions Only) ---
    const mcpDetails = el('details', null, 'aic-adv-details aic-mcp-host-details');
    const mcpOn = mcpHost?.enabled === true;
    mcpDetails.append(
      el(
        'summary',
        mcpOn
          ? tr(`🔌 可选外部回环 morphogem-mcp（已开启 · ${mcpHost.endpoint || `127.0.0.1:${mcpHost.port || ''}`}）`, `🔌 Optional Loopback morphogem-mcp (ON · ${mcpHost.endpoint || `127.0.0.1:${mcpHost.port || ''}`})`)
          : tr('🔌 可选外部回环 morphogem-mcp（默认关闭 · 仅开发者本机接入需要）', '🔌 Optional Loopback morphogem-mcp (Default OFF · Local Dev Only)')
      )
    );
    const mcpBody = el('div', null, 'aic-adv-body');
    mcpBody.append(
      el(
        'small',
        tr(
          '美术日常工作无需开启。显式开启后仅监听本机 127.0.0.1 并要求独立任务级令牌，仅开放主控十动作契约，绝不暴露人工确认 (UserDecision) 或底层 Worker 权限；吊销令牌或关闭开关立即阻断。',
          'Not needed for standard artist workflows. When explicitly enabled, binds strictly to 127.0.0.1 with revocable scoped tokens exposing only the 10 Master actions (never UserDecision or Worker tools).'
        )
      )
    );

    const mcpBar = el('div', null, 'aic-row');
    mcpBar.append(
      el(
        'span',
        mcpOn
          ? tr(`运行中：${mcpHost.endpoint || `http://127.0.0.1:${mcpHost.port || ''}/mcp`}`, `Listening: ${mcpHost.endpoint || `http://127.0.0.1:${mcpHost.port || ''}/mcp`}`)
          : tr('当前状态：已关闭（零外部端口暴露）', 'Status: Disabled (zero loopback port open)'),
        `aic-pill ${mcpOn ? 'ok' : ''}`.trim()
      ),
      button(
        mcpOn ? tr('⏹ 立即关闭回环 MCP', '⏹ Disable Loopback MCP') : tr('▶ 开启本机 127.0.0.1 MCP', '▶ Enable 127.0.0.1 MCP'),
        () => run(async () => {
          mcpHost = await callMcpHost({action: 'toggle', enabled: !mcpOn});
          if (!mcpHost.enabled) issuedMcpSecret = null;
          renderDualTrackHero();
          return mcpHost.enabled
            ? tr('✓ 已开启本机 127.0.0.1 morphogem-mcp 回环接口', '✓ Enabled 127.0.0.1 morphogem-mcp loopback')
            : tr('✓ 已关闭回环 MCP 并断开所有外部令牌连接', '✓ Disabled loopback MCP & terminated external sessions');
        }),
        mcpOn ? 'danger' : ''
      )
    );

    if (mcpOn) {
      const labelInp = input('', tr('令牌备注（选填，如外部 IDE 调试）', 'Token label (optional)'));
      labelInp.style.maxWidth = '220px';
      mcpBar.append(
        labelInp,
        button(tr('🔑 签发可撤销令牌', '🔑 Issue Scoped Token'), () => run(async () => {
          const issued = await callMcpHost({action: 'issue-token', label: labelInp.value.trim() || 'local-mcp'});
          issuedMcpSecret = issued;
          mcpHost = await callMcpHost({action: 'status'});
          renderDualTrackHero();
          return tr('✓ 已签发单次可见令牌，请复制配置（随时可一键吊销）', '✓ Issued one-time visible scoped token');
        })),
        button(tr('🚫 吊销全部令牌', '🚫 Revoke All'), () => run(async () => {
          mcpHost = await callMcpHost({action: 'revoke-all'});
          issuedMcpSecret = null;
          renderDualTrackHero();
          return tr('✓ 所有外部 MCP 令牌已立即失效', '✓ All external MCP tokens revoked immediately');
        }))
      );
    }
    mcpBody.append(mcpBar);

    if (mcpOn && issuedMcpSecret?.token) {
      const cfgStr = issuedMcpSecret.mcpConfigJson
        ? (typeof issuedMcpSecret.mcpConfigJson === 'string' ? issuedMcpSecret.mcpConfigJson : JSON.stringify(issuedMcpSecret.mcpConfigJson, null, 2))
        : JSON.stringify({endpoint: issuedMcpSecret.endpoint || mcpHost.endpoint, token: issuedMcpSecret.token}, null, 2);
      const secRow = el('div', null, 'aic-row');
      const ro = input(cfgStr, '');
      ro.readOnly = true;
      secRow.append(
        ro,
        button(tr('📋 复制配置', '📋 Copy Config'), async () => {
          try {
            await navigator.clipboard.writeText(cfgStr);
            notify(tr('✓ 已复制本机回环 MCP 接入配置', '✓ Copied loopback MCP config'));
          } catch {
            ro.select();
          }
        })
      );
      mcpBody.append(secRow);
    }

    const activeTokens = (mcpHost?.tokens || []).filter(t => !t.revokedAt);
    if (activeTokens.length) {
      const tokList = el('div', null, 'aic-probe-badges');
      for (const tok of activeTokens) {
        const revokeOne = button(`${tok.label || 'token'} (${String(tok.tokenId || '').slice(0, 8)}) ×`, () => run(async () => {
          mcpHost = await callMcpHost({action: 'revoke-token', tokenId: tok.tokenId});
          if (issuedMcpSecret?.tokenId === tok.tokenId) issuedMcpSecret = null;
          renderDualTrackHero();
          return tr('✓ 令牌已吊销并立即停止访问', '✓ Token revoked immediately');
        }));
        tokList.append(revokeOne);
      }
      mcpBody.append(tokList);
    }

    mcpDetails.append(mcpBody);
    heroHost.append(mcpDetails);
  }

  function renderChannels(selectedId = channels.activeLlm, creating = false) {
    notify();
    sidebar.replaceChildren();
    editor.replaceChildren();
    const providers = channels.providers.filter(item => item.capability === capability);
    const current = creating ? null : providers.find(item => item.id === selectedId) || providers[0];
    for (const [id, label] of Object.entries(groups)) {
      sidebar.append(button(label, () => {
        capability = id;
        renderChannels();
      }, id === capability ? 'selected' : ''));
    }
    sidebar.append(el('hr'), button(tr('＋ 新增渠道', '+ Add channel'), () => renderChannels(null, true), !current ? 'selected' : ''));
    for (const item of providers) {
      const pick = button(item.name, () => renderChannels(item.id), item === current ? 'selected' : '');
      const state = !item.enabled ? tr('已停用', 'Disabled') : item.isActive || item.id === channels.activeLlm
        ? tr('默认', 'Default') : item.configured ? tr('已配置', 'Configured') : tr('待配置', 'Not configured');
      pick.append(el('small', `${protocolNames[item.protocol] || item.protocol} · ${state}`));
      sidebar.append(pick);
    }

    const templates = channels.templates.filter(item => item.capability === capability);
    const template = el('select');
    template.append(option('', tr('自定义 / 公司中转站 (InferGate)', 'Custom / Studio Relay (InferGate)')), ...templates.map(item => option(item.templateId, item.label)));
    const name = input(current?.name);
    const protocol = el('select');
    const choices = new Set([...protocols[capability], ...templates.map(item => item.protocol)]);
    if (current) choices.add(current.protocol);
    for (const id of choices) protocol.append(option(id, protocolNames[id] || id));
    const baseUrl = input(current?.baseUrl, current?.defaultBaseUrl || 'https://…');
    const model = input(current?.model, current?.defaultModel);
    const models = el('datalist');
    models.id = 'aic-models';
    model.setAttribute('list', models.id);
    const setModels = values => models.replaceChildren(...values.map(value => option(value, value)));
    setModels(current?.cachedModels || []);
    const key = input('', current?.configured ? tr('留空保留已保存的 Key', 'Leave blank to keep the saved key') : current?.placeholder, 'password');
    const keyField = field('API Key', key, current?.maskedKey ? tr('已加密保存。密钥仅在宿主代理注入，不进入子进程。', 'Encrypted at rest. Injected only by host proxy, never exposed to workers.') : '');
    const enabled = input('', '', 'checkbox');
    enabled.checked = current?.enabled ?? true;
    const active = input('', '', 'checkbox');
    active.checked = !!current && (current.isActive || current.id === channels.activeLlm);
    active.disabled = !enabled.checked;
    enabled.onchange = () => {
      active.disabled = !enabled.checked;
      if (!enabled.checked) active.checked = false;
    };
    function updateKeyField() {
      keyField.hidden = protocol.value === 'ollama';
      if (keyField.hidden) key.value = '';
    }
    protocol.value = current?.protocol || protocols[capability][0];
    updateKeyField();
    protocol.onchange = () => {
      template.value = '';
      updateKeyField();
      setModels([]);
    };
    template.onchange = () => {
      const item = templates.find(entry => entry.templateId === template.value);
      if (!item) return;
      name.value = item.label;
      protocol.value = item.protocol;
      baseUrl.value = item.baseUrl;
      model.value = item.model;
      key.placeholder = item.placeholder || '';
      key.value = '';
      updateKeyField();
      setModels([]);
    };
    baseUrl.oninput = () => setModels([]);

    function values() {
      return {
        id: current?.id, templateId: template.value || undefined, capability, name: name.value.trim(),
        protocol: protocol.value, baseUrl: baseUrl.value.trim(), model: model.value.trim(),
        apiKey: key.value.trim() || undefined, enabled: enabled.checked,
        makeActive: capability === 'dialogue' ? enabled.checked && active.checked : undefined,
      };
    }
    const fetchModels = button(tr('获取模型', 'List models'), () => run(async () => {
      const data = await post('models', values());
      setModels(data.models);
      return tr(`获取到 ${data.models.length} 个模型，可在模型框中搜索`, `${data.models.length} models found. Search in the model field.`);
    }));
    const test = button(tr('测试连接', 'Test connection'), () => run(async () => {
      const data = await post('test', values());
      return data.message || tr('连接成功', 'Connected');
    }));
    const visionProbeBtn = ['dialogue', 'multimodal'].includes(capability) && current?.id
      ? button(tr('👁 视觉与工具体检', '👁 Vision & Tool Probe'), () => run(async () => {
          const res = await post('vision-probe', {track: 'api', providerId: current.id});
          return `${tr('对话', 'Chat')} ${res.dialogue ? '✓' : '✗'} / ${tr('工具', 'Tools')} ${res.tools ? '✓' : '✗'} / ${tr('视觉', 'Vision')} ${res.vision ? '✓' : '✗'}${res.reason ? ` (${res.reason})` : ''}`;
        }))
      : null;
    const save = button(tr('保存渠道', 'Save channel'), () => run(async () => {
      const data = values();
      if (!data.name) throw new Error(tr('请输入渠道名称', 'Enter a channel name'));
      const previousIds = new Set(channels.providers.map(item => item.id));
      channels = await post('save', data);
      key.value = '';
      renderChannels(current?.id || channels.providers.find(item => !previousIds.has(item.id))?.id);
      return tr('渠道已保存', 'Channel saved');
    }), 'primary');
    const flags = el('div', null, 'aic-row');
    flags.append(field(tr('启用', 'Enabled'), enabled));
    if (capability === 'dialogue') flags.append(field(tr('设为默认对话渠道', 'Use as default chat channel'), active));
    const actions = el('div', null, 'aic-row aic-actions');
    if (current) {
      const verb = current.builtin ? tr('重置', 'Reset') : tr('删除', 'Delete');
      actions.append(button(verb, () => {
        if (!window.confirm(tr(`确认${verb}渠道「${current.name}」并清除密钥？`, `${verb} “${current.name}” and clear its key?`))) return;
        run(async () => {
          channels = await post('delete', {id: current.id});
          renderChannels(current.id);
          return tr(`已${verb}`, current.builtin ? 'Channel reset' : 'Channel deleted');
        });
      }, 'danger'));
    }
    actions.append(test);
    if (visionProbeBtn) actions.append(visionProbeBtn);
    actions.append(save);
    editor.append(el('h3', current?.name || tr('新增渠道', 'Add channel')));
    if (!current && templates.length) editor.append(field(tr('渠道模板', 'Channel template'), template));
    const pair = el('div', null, 'aic-pair');
    pair.append(field(tr('渠道名称', 'Channel name'), name), field(tr('接口协议', 'Protocol'), protocol));
    const modelRow = el('div', null, 'aic-model');
    modelRow.append(field(tr('模型', 'Model'), model), fetchModels, models);
    editor.append(pair, field(tr('接口地址', 'Base URL'), baseUrl), keyField, modelRow);
    if (current?.protocol === 'gemini_image' && current.model === 'gemini-2.5-flash-image-preview') {
      editor.append(el('small', tr('旧预览模型可能返回 404。请获取模型列表，选择 gemini-2.5-flash-image 或其他可用生图模型并保存。', 'The old preview model may return 404. Fetch models, select gemini-2.5-flash-image or another available image model, then save.')));
    }
    editor.append(flags, actions);
  }

  function modelPicker(key, getId, value, placeholder) {
    const row = el('div', null, 'aic-model');
    const model = input(value, placeholder);
    const list = el('select');
    list.id = `aic-${key}-models`;
    list.hidden = true;
    list.style.gridColumn = '1 / -1';
    list.setAttribute('aria-label', tr('可用模型', 'Available models'));
    list.onchange = () => { if (list.value) model.value = list.value; };
    model.oninput = () => { list.value = ''; };
    const fetchModels = button(tr('获取模型', 'Get models'), () => run(async () => {
      const {models} = await post('cli-models', {id: getId()});
      list.replaceChildren(option('', tr('选择可用模型…', 'Select available model…')), ...models.map(name => option(name, name)));
      list.hidden = !models.length;
      return models.length ? tr(`获取到 ${models.length} 个模型。`, `${models.length} models found.`)
        : tr('CLI 未返回模型列表，可手动填写模型 ID。', 'No model list returned. Enter a model ID manually.');
    }));
    row.append(field(tr('模型 ID', 'Model ID'), model), fetchModels, list);
    return {row, model, reset: () => { model.value = ''; list.hidden = true; list.replaceChildren(); }};
  }

  function renderRoutes() {
    sidebar.replaceChildren(
      el('h3', tr('CLI 会话与生图排序', 'CLI Routing & Image Order')),
      el('small', tr('下方保留订阅 CLI 主/子会话模型分配与多渠道生图故障切换顺序。', 'Assign CLI Master/Worker profiles and image failover priority below.'))
    );
    if (!cliData.routes) sidebar.append(el('small', tr('尚未保存统一 CLI 路由，当前沿用默认配置。', 'Default CLI settings remain active until saved.')));
    function role(key, label, initial) {
      const pair = el('div', null, 'aic-pair');
      const select = el('select');
      if (key === 'worker') select.append(option('', tr('跟随主会话', 'Follow master')));
      for (const c of cliData.clis) {
        const item = option(c.id, c.label + (c.detectedPath ? '' : tr(' · 未检测到', ' · Not detected')));
        item.disabled = !c.detectedPath;
        select.append(item);
      }
      select.value = initial?.id ?? '';
      const picker = modelPicker(key, () => select.value, initial?.model, '');
      function sync() {
        picker.row.inert = !select.value;
        picker.model.placeholder = cliData.clis.find(c => c.id === select.value)?.model || tr('默认', 'Default');
      }
      select.onchange = () => { picker.reset(); sync(); };
      sync();
      pair.append(field(label, select), picker.row);
      editor.append(pair);
      return () => select.value ? {id: select.value, model: picker.model.value.trim()} : null;
    }
    const roles = cliData.routes || cliData.suggested;
    const master = role('master', tr('主会话 (CLI)', 'Master (CLI)'), roles?.master || {id: cliData.activeCli});
    const worker = role('worker', tr('子会话 (CLI)', 'Worker (CLI)'), roles?.worker);
    editor.append(
      el('h3', tr('生图顺序', 'Image generation order')),
      el('small', tr('从上到下调用。429 / 额度用尽立即切换，连续两次 503 后切换。API 可能计费。', 'Runs top to bottom. Switch on quota/429 or two consecutive 503s. API calls may incur charges.')),
      el('small', tr('全自动建模需在开工时单独授权 API 生图。未授权或额度不足时只用已配置的 CLI。', 'Authorize image API spending separately when starting an automatic build. Without authorization or sufficient funds, only configured image CLIs can run.'))
    );
    const choices = new Map();
    for (const c of cliData.clis) if (c.detectedPath && ['antigravity', 'codex'].includes(c.id)) choices.set(`cli:${c.id}`, c.label);
    for (const p of channels.providers) if (p.enabled && p.configured && p.capability === 'image' && p.model && ['gemini_image', 'openai_image'].includes(p.protocol)) choices.set(`api:${p.id}`, `API · ${p.name} · ${p.model}`);
    const order = [...(cliData.images || [])];
    const rows = el('div');
    function draw() {
      rows.replaceChildren();
      if (!order.length) rows.append(el('small', tr(
        '留空时，主控仅使用首个已启用且配置完整的 HTTPS 生图 API。要用 Codex 或 agy 生图，请在此添加。',
        'With no order set, Master uses only the first enabled, configured HTTPS image API. Add Codex or agy here to use it for images.'
      )));
      order.forEach((key, i) => {
        const row = el('div', null, 'aic-row');
        row.append(el('span', `${i + 1}. ${choices.get(key) || tr('渠道不可用', 'Channel unavailable')}`));
        if (i) row.append(button(tr('上移', 'Move up'), () => { order.splice(i - 1, 0, ...order.splice(i, 1)); draw(); }));
        row.append(button(tr('移除', 'Remove'), () => { order.splice(i, 1); draw(); }));
        rows.append(row);
      });
      const add = el('select');
      add.append(option('', tr('＋ 添加生图渠道', '＋ Add image channel')));
      for (const [key, label] of choices) if (!order.includes(key)) add.append(option(key, label));
      add.disabled = add.options.length === 1;
      add.onchange = () => { if (add.value) order.push(add.value); draw(); };
      rows.append(add);
    }
    draw();
    const actions = el('div', null, 'aic-row aic-actions');
    actions.append(
      button(tr('🔌 保存并实测 CLI 路由', '🔌 Save & Probe CLI Routes'), () => run(async () => {
        cliData = await post('cli-routes', {master: master(), worker: worker(), images: order.length ? order : null, summary: true});
        updateRoles?.();
        profilesChanged = true;
        const res = await post('vision-probe', {track: 'cli', probeRoutes: true});
        cliData = await post('cli-list');
        profilesChanged = false;
        ({trackCfg, mcpHost} = await fetchTrackSettings());
        renderDualTrackHero();
        editor.replaceChildren();
        renderRoutes();
        window.dispatchEvent?.(new CustomEvent('morphogem-ai-config-changed'));
        return res.vision && res.tools && res.dialogue
          ? tr('✓ 已保存路由并通过主/子四角色 MCP 与看图体检！', '✓ Saved routes and passed 4-role MCP & vision probe!')
          : tr(`已保存路由，但体检未全部通过：${res.detail || res.reason || 'disabled'}`, `Saved routes; probe incomplete: ${res.detail || res.reason || 'disabled'}`);
      })),
      button(tr('保存会话与生图', 'Save sessions & images'), () => run(async () => {
        await saveCli('cli-routes', {master: master(), worker: worker(), images: order.length ? order : null});
        editor.replaceChildren();
        renderRoutes();
        return tr('已保存，下次启动会话时生效。', 'Saved for the next session.');
      }), 'primary')
    );
    editor.append(rows, actions);
  }

  function renderCli(id) {
    notify();
    sidebar.replaceChildren();
    editor.replaceChildren();
    const current = cliData.clis.find(item => item.id === id) || cliData.clis[0];
    for (const item of cliData.clis) {
      const pick = button(item.label, () => renderCli(item.id), item === current ? 'selected' : '');
      if (item.id === cliData.activeCli) pick.append(el('small', tr('当前默认', 'Current default')));
      sidebar.append(pick);
    }
    if (!current) return notify(tr('没有可用的 CLI', 'No CLI available'), true);
    const path = input(current.path, current.detectedPath || tr('本地可执行文件路径', 'Local executable path'));
    const {model, row} = modelPicker('profile', () => current.id, current.model, tr('留空使用 CLI 默认模型', 'Leave blank for CLI default'));
    editor.append(
      el('h3', current.label),
      el('small', tr('保留本机 CLI 原生登录目录与订阅认证，按角色通过每轮私有 stdio MCP 桥安全授权。', 'Preserves native CLI login & subscription state, granting per-role tools strictly via private per-turn stdio MCP.')),
      field(tr('可执行文件路径', 'Executable path'), path, current.detectedPath ? tr(`检测到：${current.detectedPath}`, `Detected: ${current.detectedPath}`) : tr('未自动检测到', 'Not detected')),
      row
    );

    const roleBar = el('div', null, 'aic-probe-badges');
    updateRoles = () => {
      roleBar.replaceChildren();
      for (const rName of ['scheduler', 'builder', 'audit', 'blind_audit']) {
        const entry = resolveCliRoleEntry(current.id, current, rName);
        const st = entry.status || (current.detectedPath ? 'untested' : 'disabled');
        const chip = el('span', `${rName}: ${st}${entry.reason ? ` (${entry.reason})` : ''}`, `aic-pill ${st === 'enabled' ? 'ok' : st === 'disabled' ? 'warn' : ''}`);
        roleBar.append(chip);
      }
    };
    updateRoles();
    editor.append(roleBar);

    const args = el('textarea');
    if (current.id === 'custom') {
      args.rows = 3;
      args.value = JSON.stringify(current.args || []);
      editor.append(field(tr('参数（JSON 字符串数组）', 'Arguments (JSON string array)'), args,
        tr('参数明文保存，请勿填写密钥。示例：', 'Arguments are stored as plain text. Never include secrets. Example: ') + '["--model", "{model}", "{prompt}"]'));
    }
    const provider = el('select');
    provider.append(option('', tr('使用 CLI 原生登录（不绑定宿主 Key）', 'Use native CLI login (no host key binding)')));
    for (const item of channels.providers.filter(item => canBind(current.id, item))) {
      provider.append(option(item.id, item.name));
      if (item.id === current.providerId) provider.value = item.id;
    }
    provider.disabled = provider.options.length === 1;
    editor.append(field(tr('官方渠道 Key 绑定（仅旧兼容可选）', 'Official channel key (optional)'), provider,
      tr('内置 API / 中转站渠道请直接在「双轨接入」选内置引擎，宿主不会向外部 CLI 转发中转站密钥。', 'Use the Built-in API Track for studio relays; host relay secrets are never forwarded to external CLIs.')));
    const actions = el('div', null, 'aic-row aic-actions');
    if (['antigravity', 'codex', 'claude', 'gemini', 'dsh'].includes(current.id) && current.detectedPath) {
      actions.append(button(tr('🔌 实测 MCP 握手与角色封禁', '🔌 Probe MCP & Role Sandbox'), () => run(async () => {
        const trimmedModel = model.value.trim();
        const res = await post('vision-probe', {
          track: 'cli',
          cliId: current.id,
          ...(trimmedModel ? {model: trimmedModel} : {probeRoutes: true}),
        });
        cliData = await post('cli-list');
        window.dispatchEvent?.(new CustomEvent('morphogem-ai-config-changed'));
        renderCli(current.id);
        return res.vision && res.tools && res.dialogue
          ? tr(`✓ ${current.label} 四角色私有 MCP 握手与看图体检全部通过`, `✓ ${current.label} 4-role MCP & vision probe passed`)
          : tr(`未通过四角色隔离或视觉校验：${res.detail || res.reason || 'disabled'}`, `Role sandbox/vision probe blocked: ${res.detail || res.reason || 'disabled'}`);
      })));
    }
    actions.append(button(tr('保存 CLI 配置', 'Save CLI profile'), () => run(async () => {
      let argv = [];
      if (current.id === 'custom') {
        try { argv = JSON.parse(args.value.trim() || '[]'); } catch { argv = null; }
        if (!Array.isArray(argv) || !argv.every(arg => typeof arg === 'string')) {
          throw new Error(tr('参数必须是 JSON 字符串数组', 'Arguments must be a JSON array of strings'));
        }
      }
      await saveCli('cli-save', {id: current.id, activate: false, path: path.value.trim(), model: model.value.trim(), args: argv, providerId: provider.value});
      renderCli(current.id);
      return tr('CLI 配置已保存', 'CLI profile saved');
    }), 'primary'));
    editor.append(actions);
    if (current.id === 'antigravity') window.dispatchEvent(new CustomEvent('morphogem-agy-profile', {detail: {editor, unified: !!cliData.routes}}));
  }

  load(opts?.initialTab || 'routes');
}
