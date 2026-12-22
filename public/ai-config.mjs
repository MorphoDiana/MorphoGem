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
  if (['save', 'delete', 'cli-save', 'cli-routes'].includes(action)) {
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
  const title = 'CLI · API Keys';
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
  const routeTab = button(tr('会话与生图', 'Sessions & images'), () => load('routes'));
  const channelTab = button(tr('API 渠道', 'API channels'), () => load('channels'));
  const cliTab = button(tr('CLI 配置','CLI profiles'), () => load('cli'));
  tabs.append(routeTab, cliTab, channelTab);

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

  function load(tab) {
    run(async () => {
      channelTab.setAttribute('aria-pressed', String(tab==='channels'));
      cliTab.setAttribute('aria-pressed', String(tab==='cli'));
      routeTab.setAttribute('aria-pressed', String(tab==='routes'));
      sidebar.replaceChildren();
      editor.replaceChildren();
      channels ??= await post('list');
      if (tab!=='channels') {
        cliData = await post('cli-list');
        if (tab==='routes') renderRoutes();
        else renderCli(cliData.activeCli);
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
    editor.append(pair, field(tr('接口地址', 'Base URL'), baseUrl), keyField, modelRow);
    if (current?.protocol==='gemini_image' && current.model==='gemini-2.5-flash-image-preview') {
      editor.append(el('small',tr('旧预览模型可能返回 404。请获取模型列表，选择 gemini-2.5-flash-image 或其他可用生图模型并保存。','The old preview model may return 404. Fetch models, select gemini-2.5-flash-image or another available image model, then save.')));
    }
    editor.append(flags,actions);
  }

  function modelPicker(key, getId, value, placeholder) {
    const row = el('div', null, 'aic-model');
    const model = input(value, placeholder);
    const list = el('select');
    list.id = `aic-${key}-models`;
    list.hidden = true;
    list.style.gridColumn = '1 / -1';
    list.setAttribute('aria-label',tr('可用模型','Available models'));
    list.onchange = ()=>{if (list.value) model.value = list.value;};
    model.oninput = ()=>{list.value = '';};
    const fetchModels = button(tr('获取模型','Get models'), () => run(async () => {
      const {models} = await post('cli-models',{id:getId()});
      list.replaceChildren(option('',tr('选择可用模型…','Select available model…')),...models.map(name=>option(name,name)));
      list.hidden = !models.length;
      return models.length ? tr(`获取到 ${models.length} 个模型。`,`${models.length} models found.`)
        : tr('CLI 未返回模型列表，可手动填写模型 ID。','No model list returned. Enter a model ID manually.');
    }));
    row.append(field(tr('模型 ID','Model ID'),model),fetchModels,list);
    return {row,model,reset:()=>{model.value='';list.hidden=true;list.replaceChildren();}};
  }

  function renderRoutes() {
    sidebar.replaceChildren(el('h3',tr('本机设置','Local settings')),el('small',tr('适用于节点工作流与 Blender Agent 的并行部件。模型留空使用对应 CLI 配置。','Applies to node workflows and parallel Blender Agent parts. Blank models use the CLI profile.')));
    if (!cliData.routes) sidebar.append(el('small',tr('尚未保存统一设置，当前沿用旧配置。','Legacy settings remain active until you save.')));
    function role(key,label,initial) {
      const pair = el('div',null,'aic-pair');
      const select = el('select');
      if (key==='worker') select.append(option('',tr('跟随主会话','Follow master')));
      for (const c of cliData.clis) {
        const item = option(c.id,c.label+(c.detectedPath?'':tr(' · 未检测到',' · Not detected')));
        item.disabled = !c.detectedPath;
        select.append(item);
      }
      select.value = initial?.id ?? '';
      const picker = modelPicker(key,()=>select.value,initial?.model,'');
      function sync() {
        picker.row.inert = !select.value;
        picker.model.placeholder = cliData.clis.find(c=>c.id===select.value)?.model || tr('默认','Default');
      }
      select.onchange = ()=>{picker.reset(); sync();};
      sync();
      pair.append(field(label,select),picker.row);
      editor.append(pair);
      return ()=>select.value ? {id:select.value,model:picker.model.value.trim()} : null;
    }
    const roles = cliData.routes || cliData.suggested;
    const master = role('master',tr('主会话','Master'),roles?.master || {id:cliData.activeCli});
    const worker = role('worker',tr('子会话','Worker'),roles?.worker);
    editor.append(el('h3',tr('生图顺序','Image generation order')),el('small',tr('从上到下调用。429 / 额度用尽立即切换，连续两次 503 后切换。API 可能计费。','Runs top to bottom. Switch on quota/429 or two consecutive 503s. API calls may incur charges.')));
    const choices = new Map();
    for (const c of cliData.clis) if (c.detectedPath && ['antigravity','codex'].includes(c.id)) choices.set(`cli:${c.id}`,c.label);
    for (const p of channels.providers) if (p.enabled && p.configured && p.capability==='image' && p.model && ['gemini_image','openai_image'].includes(p.protocol)) choices.set(`api:${p.id}`,`API · ${p.name} · ${p.model}`);
    const order = [...(cliData.images || [])];
    const rows = el('div');
    function draw() {
      rows.replaceChildren();
      if (!order.length) rows.append(el('small',tr('默认：当前 Codex / agy 优先，限额时使用匹配的已启用生图 API。','Default: current Codex / agy, then its matching enabled image API on capacity errors.')));
      order.forEach((key,i)=>{
        const row = el('div',null,'aic-row');
        row.append(el('span',`${i+1}. ${choices.get(key) || tr('渠道不可用','Channel unavailable')}`));
        if (i) row.append(button(tr('上移','Move up'),()=>{order.splice(i-1,0,...order.splice(i,1));draw();}));
        row.append(button(tr('移除','Remove'),()=>{order.splice(i,1);draw();}));
        rows.append(row);
      });
      const add = el('select');
      add.append(option('',tr('＋ 添加生图渠道','＋ Add image channel')));
      for (const [key,label] of choices) if (!order.includes(key)) add.append(option(key,label));
      add.disabled = add.options.length===1;
      add.onchange = ()=>{if(add.value) order.push(add.value);draw();};
      rows.append(add);
    }
    draw();
    const actions = el('div',null,'aic-row aic-actions');
    actions.append(button(tr('保存会话与生图','Save sessions & images'),()=>run(async()=>{
      cliData = await post('cli-routes',{master:master(),worker:worker(),images:order.length ? order : null});
      editor.replaceChildren();
      renderRoutes();
      return tr('已保存，下次启动会话时生效。','Saved for the next session.');
    }),'primary'));
    editor.append(rows,actions);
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
    const {model,row} = modelPicker('profile',()=>current.id,current.model,tr('留空使用 CLI 默认模型','Leave blank for CLI default'));
    editor.append(el('h3', current.label), el('small', tr('改动路径或绑定后请先保存，再获取模型。主、子会话在「会话与生图」分配。','Save changes to the path or binding before fetching models. Assign roles in Sessions & images.')),
      field(tr('可执行文件路径', 'Executable path'), path, current.detectedPath ? tr(`检测到：${current.detectedPath}`, `Detected: ${current.detectedPath}`) : tr('未自动检测到', 'Not detected')),
      row);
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
    actions.append(button(tr('保存 CLI 配置', 'Save CLI profile'), () => run(async () => {
      let argv = [];
      if (current.id === 'custom') {
        try { argv = JSON.parse(args.value.trim() || '[]'); } catch { argv = null; }
        if (!Array.isArray(argv) || !argv.every(arg => typeof arg === 'string')) {
          throw new Error(tr('参数必须是 JSON 字符串数组', 'Arguments must be a JSON array of strings'));
        }
      }
      cliData = await post('cli-save', {id: current.id, activate:false, path: path.value.trim(), model: model.value.trim(), args: argv, providerId: provider.value});
      renderCli(current.id);
      return tr('CLI 配置已保存', 'CLI profile saved');
    }), 'primary'));
    editor.append(actions);
    if (current.id==='antigravity') window.dispatchEvent(new CustomEvent('morphogem-agy-profile',{detail:{editor,unified:!!cliData.routes}}));
  }

  load('routes');
}
