import {tr} from './i18n.mjs';
import {
  defaultConcurrency,
  isQuadTopology,
  limits,
  modelSettings,
  highModels,
  QUAD_MIN_PCT,
} from './agent-model-settings.mjs';

// Keep an explicitly previewed version across canvas redraws, not across projects.
const chosen = new WeakMap();

export function settingsCard(graph, node, {change, preview, generate, toast, busy}) {
  const card = document.createElement('div');
  card.dataset.compactKeep = '1';
  card.className = 'ng-body';
  card.innerHTML = `
    <small>${tr(
      '统一综合流程配置（柔体视图直连 Tripo，硬表面 BlenderMCP 出白模后默认送 Tripo 上色）。留空项由系统自动规划。',
      'Unified hybrid pipeline settings (Soft→Tripo, Hard-Surface→BlenderMCP Clay + Tripo Retexture). Blank targets are automatic.'
    )}</small>
    <div class="ng-row2">
      <label class="ng-field"><span>${tr('硬表面上色通道', 'Hard-surface coloring')}</span><select class="ng-input" name="hardSurfaceColoring">
        <option value="tripo">${tr('Tripo 上色（推荐）', 'Tripo Retexture (Recommended)')}</option>
        <option value="blender">${tr('本地 Blender 上色', 'Local Blender R2P + PBR')}</option>
      </select></label>
      <label class="ng-field"><span>${tr('柔体 Tripo 网格', 'Soft-body Tripo mesh')}</span><select class="ng-input" name="tripoQuality">
        <option value="high">${tr('HD 高精度 (H3.5)', 'HD High-Res (H3.5)')}</option>
        <option value="smart">${tr('Smart 四边面 (P2.0)', 'Smart Quad (P2.0)')}</option>
      </select></label>
    </div>
    <div class="ng-row2">
      <label class="ng-field"><span>${tr('Tripo 贴图精度', 'Tripo texture size')}</span><select class="ng-input" name="tripoTextureSize">
        <option value="4096">4K PBR</option>
        <option value="8192">8K PBR</option>
      </select></label>
      <label class="ng-field"><span>${tr(`并行部件数 (1–8) · 默认 ${defaultConcurrency}`, `Parallel parts (1–8) · default ${defaultConcurrency}`)}</span><input class="ng-input" name="concurrency" type="number"></label>
    </div>
    <small>${tr('并行部件数也限制正视图通过后可同时生成的整机视图数。','Parallel parts also limits simultaneous whole-model views after the front check.')}</small>
    <div style="display:flex;gap:10px;flex-wrap:wrap;font-size:11px;color:#cbd5e1">
      <label><input type="checkbox" name="tripoSmartUv"> ${tr('Tripo Smart UV', 'Tripo Smart UV')}</label>
      <label><input type="checkbox" name="tripoPbr"> ${tr('PBR 材质', 'PBR maps')}</label>
      <label><input type="checkbox" name="tripoRemoveLighting"> ${tr('去光影', 'Remove lighting')}</label>
    </div>
    <div class="ng-row2">
      <label class="ng-field"><span>${tr('拆分部件数 (1–64)', 'Parts (1–64)')}</span><input class="ng-input" name="parts" type="number"></label>
      <label class="ng-field"><span>${tr('高模总面数 (±10%)', 'High faces (±10%)')}</span><input class="ng-input" name="faces" type="number"></label>
    </div>
    <label class="ng-field"><span>${tr('硬表面白模拓扑', 'Hard-surface topology')}</span><select class="ng-input" name="topology">
      <option value="auto">${tr('自动（默认）', 'Auto (default)')}</option>
      <option value="quad">${tr(`四边面 Quad（≥${QUAD_MIN_PCT}% · 0 N-gon）`, `Quad mesh (≥${QUAD_MIN_PCT}% · 0 N-gons)`)}</option>
    </select></label>
    <small data-quad-hint></small>
    <strong>${tr('阶段达标分数 (1–100)', 'Stage pass scores (1–100)')}</strong>
    <div class="ng-row2">
      <label class="ng-field"><span>${tr('硬表面白模', 'Clay')}</span><input class="ng-input" name="clayThreshold" type="number"></label>
      <label class="ng-field"><span>${tr('尝试上限 (1–20)', 'Max attempts (1–20)')}</span><input class="ng-input" name="maxIterations" type="number"></label>
      <label class="ng-field" data-blender-color-opt><span>${tr('本地上色', 'Local color')}</span><input class="ng-input" name="coloringThreshold" type="number"></label>
      <label class="ng-field" data-blender-color-opt><span>${tr('本地材质', 'Local PBR')}</span><input class="ng-input" name="materialThreshold" type="number"></label>
    </div>
    <small data-color-hint></small>
    <label><input type="checkbox" name="lowPoly"> ${tr('追加低模拓扑 · 保留高模', 'Add low-poly mesh · retain high model')}</label>
    <div data-low class="ng-body">
      <label class="ng-field"><span>${tr('低模面数 (±5%) · 留空保形优先', 'Low faces (±5%) · blank protects shape')}</span><input class="ng-input" name="lowFaces" type="number"></label>
      <small data-low-hint></small>
      <label><input type="checkbox" name="automatic"> ${tr('建模完成后自动生成低模', 'Auto-generate after build completes')}</label>
      <label class="ng-field"><span>${tr('手动确认高模版本', 'Confirm high model manually')}</span><select data-high-select></select></label>
      <div class="ng-row2"><button type="button" class="ng-btn">${tr('预览高模', 'Preview high')}</button><button type="button" class="ng-btn amber">${tr('确认并生成低模', 'Confirm & build low')}</button></div>
    </div>`;

  const low = card.querySelector('[data-low]');
  const topologySelect = card.querySelector('select[name="topology"]');
  const hardColorSelect = card.querySelector('select[name="hardSurfaceColoring"]');
  const tripoQualitySelect = card.querySelector('select[name="tripoQuality"]');
  const tripoTexSelect = card.querySelector('select[name="tripoTextureSize"]');
  const quadHint = card.querySelector('[data-quad-hint]');
  const colorHint = card.querySelector('[data-color-hint]');
  const lowHint = card.querySelector('[data-low-hint]');
  const blenderColorOpts = [...card.querySelectorAll('[data-blender-color-opt]')];
  const inputs = [...card.querySelectorAll('input')];

  const sync = () => {
    const eff = modelSettings(node.params || {});
    const quad = isQuadTopology(eff);
    const useTripoColor = eff.hardSurfaceColoring !== 'blender';
    for (const field of inputs) {
      if (field.type === 'checkbox') field.checked = eff[field.name] === true;
      else field.value = eff[field.name] ?? field.defaultValue;
      field.disabled = busy;
    }
    topologySelect.value = quad ? 'quad' : 'auto';
    hardColorSelect.value = eff.hardSurfaceColoring;
    tripoQualitySelect.value = eff.tripoQuality;
    tripoTexSelect.value = String(eff.tripoTextureSize);
    for (const sel of [topologySelect, hardColorSelect, tripoQualitySelect, tripoTexSelect]) {
      sel.disabled = busy;
    }
    for (const optEl of blenderColorOpts) {
      optEl.style.display = useTripoColor ? 'none' : '';
    }
    colorHint.textContent = useTripoColor
      ? tr('硬表面白模达标后自动送 Tripo 上色（若未登录 Tripo 将暂停提示登录，可随时在此切回本地 Blender 上色）。',
           'Hard-surface clay goes directly to Tripo Retexture once passed (pauses if Tripo is signed out; switch to local Blender anytime).')
      : tr('硬表面将在白模达标后继续使用本地 Blender R2P 投影上色与 PBR 材质。',
           'Hard-surface parts will use local Blender R2P coloring and PBR material stages.');
    quadHint.textContent = quad
      ? tr(`原生四边布线并校验成品（≥${QUAD_MIN_PCT}% 四边面、0 N-gon）。`, `Native quad modeling verified at ≥${QUAD_MIN_PCT}% quads and 0 N-gons.`)
      : tr('不限制四边面比例；切至四边面将要求原生四边布线。', 'No quad-ratio constraint; switch to Quad for native quad modeling.');
    lowHint.textContent = quad
      ? tr(`四边面保形减面，回读校验 ≥${QUAD_MIN_PCT}% 四边面与 0 N-gon。`, `Quad-preserving simplification verified at ≥${QUAD_MIN_PCT}% quads and 0 N-gons.`)
      : tr('自动简化拓扑，非手工四边布线。', 'Automatic simplification, not hand-built quad flow.');
    low.style.display = eff.lowPoly ? 'flex' : 'none';
  };

  const applyPatch = patch => {
    try {
      change(modelSettings({...node.params, ...patch}));
    } catch (err) { toast(err.message); }
    sync();
  };

  topologySelect.onchange = () => applyPatch({topology: topologySelect.value});
  hardColorSelect.onchange = () => applyPatch({hardSurfaceColoring: hardColorSelect.value});
  tripoQualitySelect.onchange = () => applyPatch({tripoQuality: tripoQualitySelect.value});
  tripoTexSelect.onchange = () => applyPatch({tripoTextureSize: Number(tripoTexSelect.value)});

  for (const field of inputs) {
    if (field.type === 'number') {
      const [min, max, fallback] = limits[field.name];
      if (fallback !== undefined) field.defaultValue = String(fallback);
      Object.assign(field, {min, max, step: 1, placeholder: field.defaultValue || tr('自动', 'Auto')});
    }
    field.onchange = () => {
      try {
        if (!field.checkValidity()) throw Error(field.validationMessage);
        const value = field.type === 'checkbox'
          ? field.checked
          : field.value === ''
            ? (Number(field.defaultValue) || null)
            : field.valueAsNumber;
        change(modelSettings({...node.params, [field.name]: value}));
      } catch (err) { toast(err.message); }
      sync();
    };
  }
  sync();

  const models = highModels(graph);
  const select = card.querySelector('[data-high-select]');
  const [show, build] = card.querySelectorAll('button');
  for (const {candidate: c} of models) {
    select.add(new Option(`v${c.version} · ${c.checkpointId.slice(0, 8)}${c.faces ? ` · ${c.faces} ${tr('面', 'faces')}` : ''}`, c.id));
  }
  if (!models.length) select.add(new Option(tr('等待生成整模成品', 'Waiting for a final model'), ''));
  if (chosen.has(node)) select.value = chosen.get(node);
  select.disabled = !models.length || busy;
  const updateButtons = () => {
    show.disabled = !select.value;
    build.disabled = busy || !select.value;
  };
  select.onchange = () => { chosen.set(node, select.value); updateButtons(); };
  updateButtons();
  show.onclick = () => {
    chosen.set(node, select.value);
    preview(models[select.selectedIndex]);
  };
  build.onclick = async () => {
    const {candidate} = models[select.selectedIndex];
    build.disabled = true;
    build.textContent = tr('拓扑处理中…', 'Building…');
    try { await generate(candidate); }
    catch (err) { toast(err.message); }
    finally { build.disabled = false; build.textContent = tr('确认并生成低模', 'Confirm & build low'); }
  };
  return card;
}
