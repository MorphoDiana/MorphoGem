import {tr} from './i18n.mjs';
import {defaultConcurrency,limits,modelSettings,highModels} from './agent-model-settings.mjs';

// Keep an explicitly previewed version across canvas redraws, not across projects.
const chosen = new WeakMap();

export function settingsCard(graph,node,{change,preview,generate,toast,busy}) {
  const card = document.createElement('div');
  card.dataset.compactKeep = '1';
  card.className = 'ng-body';
  card.innerHTML = `
    <small>${tr('本工程 · 仅 Blender Agent，无需连线。部件数和面数留空自动。','Project-wide · Blender Agent only. No wires. Blank part and face targets are automatic.')}</small>
    <div class="ng-row2">
      <label class="ng-field"><span>${tr('拆分部件数 (1–64)','Parts (1–64)')}</span><input class="ng-input" name="parts" type="number"></label>
      <label class="ng-field"><span>${tr('高模总面数 (±10%)','High faces (±10%)')}</span><input class="ng-input" name="faces" type="number"></label>
    </div>
    <small>${tr('按整模多边形计。结构、开孔、轮廓优先用几何表现。','Whole-model polygons. Build structural detail, openings and silhouettes as geometry.')}</small>
    <label class="ng-field"><span>${tr(`并行部件数 (1–8) · 默认 ${defaultConcurrency}，1 为串行`,`Parallel parts (1–8) · default ${defaultConcurrency}, 1 = serial`)}</span><input class="ng-input" name="concurrency" type="number"></label>
    <strong>${tr('阶段达标分数 (1–100)','Stage pass scores (1–100)')}</strong>
    <div class="ng-row2">
      <label class="ng-field"><span>${tr('白模','Clay')}</span><input class="ng-input" name="clayThreshold" type="number"></label>
      <label class="ng-field"><span>${tr('上色','Coloring')}</span><input class="ng-input" name="coloringThreshold" type="number"></label>
      <label class="ng-field"><span>${tr('材质','Material')}</span><input class="ng-input" name="materialThreshold" type="number"></label>
      <label class="ng-field"><span>${tr('尝试上限 (1–20)','Max attempts (1–20)')}</span><input class="ng-input" name="maxIterations" type="number"></label>
    </div>
    <small>${tr('每个部件的每个阶段单独计次，含首次尝试。达到上限仍未达标时暂停，不进入下一阶段。','Attempts count separately for each part and stage, including the first try. If the score is still below target at the limit, the workflow pauses without advancing.')}</small>
    <label><input type="checkbox" name="lowPoly"> ${tr('追加低模拓扑 · 保留高模','Add low-poly mesh · retain high model')}</label>
    <div data-low class="ng-body">
      <label class="ng-field"><span>${tr('低模面数 (±5%) · 留空保形优先','Low faces (±5%) · blank protects shape')}</span><input class="ng-input" name="lowFaces" type="number"></label>
      <small>${tr('自动简化拓扑，非手工四边布线。','Automatic simplification, not hand-built quad flow.')}</small>
      <label><input type="checkbox" name="automatic"> ${tr('Goal 模式完成后自动生成','Generate after Goal mode completes')}</label>
      <label class="ng-field"><span>${tr('手动确认高模版本','Confirm high model manually')}</span><select></select></label>
      <div class="ng-row2"><button type="button" class="ng-btn">${tr('预览高模','Preview high')}</button><button type="button" class="ng-btn amber">${tr('确认并生成低模','Confirm & build low')}</button></div>
    </div>`;
  const low = card.querySelector('[data-low]');
  const inputs = [...card.querySelectorAll('input')];
  const sync = () => {
    for (const field of inputs) {
      if (field.type === 'checkbox') field.checked = node.params[field.name] === true;
      else field.value = node.params[field.name] ?? field.defaultValue;
      field.disabled = busy;
    }
    low.style.display = node.params.lowPoly ? 'flex' : 'none';
  };
  for (const field of inputs) {
    if (field.type === 'number') {
      const [min,max,fallback] = limits[field.name];
      if (fallback !== undefined) field.defaultValue = String(fallback);
      Object.assign(field,{min,max,step:1,placeholder:field.defaultValue || tr('自动','Auto')});
    }
    field.onchange = () => {
      try {
        if (!field.checkValidity()) throw Error(field.validationMessage);
        const value = field.type === 'checkbox' ? field.checked : field.value === '' ? (Number(field.defaultValue) || null) : field.valueAsNumber;
        change(modelSettings({...node.params,[field.name]:value}));
      } catch (err) { toast(err.message); }
      sync();
    };
  }
  sync();
  const models = highModels(graph);
  const select = card.querySelector('select');
  const [show,build] = card.querySelectorAll('button');
  for (const {candidate:c} of models) {
    select.add(new Option(`v${c.version} · ${c.checkpointId.slice(0,8)}${c.faces ? ` · ${c.faces} ${tr('面','faces')}` : ''}`,c.id));
  }
  if (!models.length) select.add(new Option(tr('等待 Agent 生成整模成品','Waiting for a final model'),''));
  if (chosen.has(node)) select.value = chosen.get(node);
  select.disabled = !models.length || busy;
  const updateButtons = () => {
    show.disabled = !select.value;
    build.disabled = busy || !select.value;
  };
  select.onchange = () => { chosen.set(node,select.value); updateButtons(); };
  updateButtons();
  show.onclick = () => {
    chosen.set(node,select.value);
    preview(models[select.selectedIndex]);
  };
  build.onclick = async () => {
    const {candidate} = models[select.selectedIndex];
    build.disabled = true;
    build.textContent = tr('拓扑处理中…','Building…');
    try { await generate(candidate); }
    catch (err) { toast(err.message); }
    finally { build.disabled = false; build.textContent = tr('确认并生成低模','Confirm & build low'); }
  };
  return card;
}
