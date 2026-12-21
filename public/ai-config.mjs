import {tr} from './i18n.mjs';

const protocols = {
  dialogue: ['openai', 'anthropic', 'gemini', 'ollama'],
  image: ['openai_image', 'gemini_image', 'mcp_image'],
  model3d: ['tripo', 'meshy', 'openai'],
  multimodal: ['openai', 'gemini', 'anthropic', 'ollama'],
};
const protocolNames = {
  openai: 'OpenAI', anthropic: 'Anthropic Messages', gemini: 'Google Gemini', ollama: 'Ollama / LM Studio',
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
  if (['save', 'delete', 'cli-save'].includes(action)) {
    window.dispatchEvent(new CustomEvent('morphogem-ai-config-changed'));
  }
  return data;
}

export function openAiConfig() {
  if (document.querySelector('dialog.ai-config[open]')) return;
  const groups = {
    dialogue: tr('智能对话与导演', 'Chat & direction'), image: tr('图像与四视图', 'Images & four views'),
    model3d: tr('3D 资产生成', '3D assets'), multimodal: tr('视觉与多模态', 'Vision & multimodal'),
  };
  const dialog = el('dialog', null, 'studio-dialog ai-config');
  const header = el('div', null, 'dialog-top');
  const title = tr('AI 配置', 'AI settings');
  dialog.setAttribute('aria-label', title);
  const close = button('×', () => dialog.close());
  close.setAttribute('aria-label', tr('关闭', 'Close'));
  header.append(el('h2', title), close);
  const tabs = el('div', null, 'aic-row');
  const body = el('div', null, 'aic-body');
  const sidebar = el('div', null, 'aic-side');
  const editor = el('div', null, 'aic-editor');
  const status = el('div', null, 'aic-status');
  status.setAttribute('role', 'status');
  body.append(sidebar, editor);
  dialog.append(header, tabs, body, status);
  dialog.onclose = () => dialog.remove();
  dialog.onkeydown = event => event.stopPropagation();
  document.body.append(dialog);
  dialog.showModal();

  let channels, cliData;
  let capability = 'dialogue';
  const channelTab = button(tr('API 渠道', 'API channels'), () => load(false));
  const cliTab = button('Blender Agent CLI', () => load(true));
  tabs.append(channelTab, cliTab);

  function notify(text = '', error = false) {
    status.textContent = text;
    status.classList.toggle('error', error);
  }

  async function run(task) {
    if (body.inert) return;
    tabs.inert = body.inert = true;
    notify(tr('处理中…', 'Working…'));
    try {
      const message = await task();
      notify(message);
    } catch (error) {
      notify(error.message, true);
    } finally {
      tabs.inert = body.inert = false;
    }
  }

  function load(cli) {
    run(async () => {
      channelTab.setAttribute('aria-pressed', String(!cli));
      cliTab.setAttribute('aria-pressed', String(cli));
      sidebar.replaceChildren();
      editor.replaceChildren();
      channels ??= await post('list');
      if (cli) {
        cliData = await post('cli-list');
        renderCli(cliData.activeCli);
      } else {
        renderChannels();
      }
    });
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
    template.append(option('', tr('自定义', 'Custom')), ...templates.map(item => option(item.templateId, item.label)));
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
    const keyField = field('API Key', key, current?.maskedKey ? tr('已加密保存。更改地址或协议时需重新输入。','Stored encrypted. Re-enter when changing endpoint or protocol.') : '');
    const enabled = input('', '', 'checkbox');
    enabled.checked = current?.enabled ?? true;
    const active = input('', '', 'checkbox');
    active.checked = !!current && (current.isActive || current.id === channels.activeLlm);
    active.disabled = !enabled.checked;
    enabled.onchange = () => {
      active.disabled = !enabled.checked;
      if (!enabled.checked) active.checked = false;
    };
    function updateKeyField(source) {
      keyField.hidden = protocol.value === 'ollama';
      if (keyField.hidden) key.value = '';
    }
    protocol.value = current?.protocol || protocols[capability][0];
    updateKeyField(current);
    protocol.onchange = () => {
      template.value = '';
      updateKeyField(current);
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
      updateKeyField(item);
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
    actions.append(test, save);
    editor.append(el('h3', current?.name || tr('新增渠道', 'Add channel')));
    if (!current && templates.length) editor.append(field(tr('渠道模板', 'Channel template'), template));
    const pair = el('div', null, 'aic-pair');
    pair.append(field(tr('渠道名称', 'Channel name'), name), field(tr('接口协议', 'Protocol'), protocol));
    const modelRow = el('div', null, 'aic-model');
    modelRow.append(field(tr('模型', 'Model'), model), fetchModels, models);
    editor.append(pair, field(tr('接口地址', 'Base URL'), baseUrl), keyField, modelRow, flags, actions);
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
    const model = input(current.model, tr('留空使用 CLI 默认模型', 'Leave blank for the CLI default'));
    editor.append(el('h3', current.label), el('small', tr('保存后，选中的 CLI 将成为本地 Blender Agent 的默认工具，不影响原有节点。', 'Saving sets the default CLI for the local Blender Agent only. Existing nodes are unaffected.')),
      field(tr('可执行文件路径', 'Executable path'), path, current.detectedPath ? tr(`检测到：${current.detectedPath}`, `Detected: ${current.detectedPath}`) : tr('未自动检测到', 'Not detected')),
      field(tr('模型', 'Model'), model));
    const args = el('textarea');
    if (current.id === 'custom') {
      args.rows = 3;
      args.value = JSON.stringify(current.args || []);
      editor.append(field(tr('参数（JSON 字符串数组）', 'Arguments (JSON string array)'), args,
        tr('参数明文保存，请勿填写密钥。示例：', 'Arguments are stored as plain text. Never include secrets. Example: ') + '["--model", "{model}", "{prompt}"]'));
    }
    const provider = el('select');
    provider.append(option('', tr('不绑定 Key', 'No key binding')));
    for (const item of channels.providers.filter(item => canBind(current.id, item))) {
      provider.append(option(item.id, item.name));
      if (item.id === current.providerId) provider.value = item.id;
    }
    provider.disabled = provider.options.length === 1;
    editor.append(field(tr('绑定渠道 Key（可选）', 'Channel key (optional)'), provider,
      tr('仅支持 PATH 检测到的 CLI 和协议匹配的官方对话渠道。绑定后该程序可读取密钥，请确认路径可信。', 'Requires a CLI detected on PATH and an official chat endpoint. Verify the executable before granting it access to the key.')));
    const actions = el('div', null, 'aic-row aic-actions');
    actions.append(button(tr('保存并设为默认', 'Save as default'), () => run(async () => {
      let argv = [];
      if (current.id === 'custom') {
        try { argv = JSON.parse(args.value.trim() || '[]'); } catch { argv = null; }
        if (!Array.isArray(argv) || !argv.every(arg => typeof arg === 'string')) {
          throw new Error(tr('参数必须是 JSON 字符串数组', 'Arguments must be a JSON array of strings'));
        }
      }
      cliData = await post('cli-save', {id: current.id, path: path.value.trim(), model: model.value.trim(), args: argv, providerId: provider.value});
      renderCli(cliData.activeCli);
      return tr('Blender Agent 默认 CLI 已保存', 'Default Blender Agent CLI saved');
    }), 'primary'));
    editor.append(actions);
  }

  load(false);
}
