import {tr, getLocale, onLocaleChange} from './i18n.mjs';
import {openImageZoom} from './image-zoom.mjs';
import {W,H,DX,DY,layout,editable,rangeFor,targetParts,runOf,formatDuration,computeTraceTimings} from './agent-flow-layout.mjs';

const roleName = role => ({
  builder:tr('制作中','Building'), audit:tr('独立审核','Auditing'), blind_audit:tr('独立盲审','Blind critic'),
  mirror:tr('镜像生成','Mirroring'),
  scheduler:tr('调度中','Scheduling'), r2p:tr('重绘上色','Render-to-Paint'), tripo:tr('Tripo 云端处理','Tripo Cloud'),
})[role] || role || '';

const isInspection = s => s && (s.id.startsWith('inspection-') || !s.stage || s.stage === 'inspect');
const stageName = stage => ({
  scheduler:tr('主控','Master'),
  bom:tr('智能拆件','BOM'), whole_views:tr('整体视图','Whole views'), part_design:tr('部件设计','Part design'),
  part_views:tr('部件视图','Part views'), assembly:tr('装配','Assembly'), final:tr('成品','Final'), lowpoly:tr('低模拓扑','Low-poly'),
  inspect:tr('检查','Inspection'), clay:tr('Blender 白模','Clay'), coloring:tr('上色','Coloring'), material:tr('材质','Material'),
  tripo_mesh:tr('Tripo 柔体建模','Tripo Soft Mesh'), tripo_retexture:tr('Tripo 上色','Tripo Retexture'),
})[stage] || stage;
// The same surface can follow different routes in different tasks. A BOM alone
// has no engine evidence. Show only the route of the displayed checkpoint.
function surfaceBadge(st,stage) {
  const surface = st==='organic' ? tr('🫧 柔体','🫧 Organic')
    : st==='hard_surface' ? tr('⚙️ 硬表面','⚙️ Hard surface') : '';
  if (!surface) return '';
  const engine = ['tripo_mesh','tripo_retexture'].includes(stage) ? 'Tripo'
    : ['clay','coloring','material'].includes(stage) ? 'Blender' : '';
  return [surface,engine].filter(Boolean).join(' · ');
}
const label = r => [stageName(r.stage),r.step?.partName || r.partId].filter(Boolean).join(' · ');
function el(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text != null) node.textContent = text;
  if (tag === 'button') node.type = 'button';
  return node;
}
function image({url,label}) {
  const img = el('img');
  img.alt = label;
  img.draggable = false;
  img.src = url;
  return img;
}
function zoomHistory(row, rows) {
  return {selectedId:row.id, versions:rows.filter(v => v.group === row.group).map((v,i) => ({
    id:v.id, title:`V${i+1}`, score:v.score, items:v.items,
  }))};
}
const MESH_STAGES = new Set(['clay', 'coloring', 'material', 'tripo_mesh', 'tripo_retexture', 'assembly', 'final', 'lowpoly']);
const STAGE_PRIORITY = {final: 6, assembly: 5, tripo_retexture: 4, tripo_mesh: 4, material: 4, coloring: 3, clay: 2, lowpoly: 1};
const isViews = row => ['part_views','whole_views'].includes(row.stage);
const isMeshRow = row => Boolean(row && MESH_STAGES.has(row.stage) && (row.step?.sha256 || row.published?.length));
const isLocalMeshRow = row => Boolean(row && MESH_STAGES.has(row.stage) && row.step?.sha256 && !row.step?.legacy && !row.step?.reference);
const scoreValue = row => Number.isFinite(row?.score) ? row.score : (Number.isFinite(row?.step?.scriptScore) ? row.step.scriptScore : null);

function rankExportRows(allRows, {count = 4, dedupeByPart = true, includeVetoed = true} = {}) {
  const candidates = allRows.filter(r => isLocalMeshRow(r) && (includeVetoed || !r.step?.audit?.hardVeto));
  const sorted = [...candidates].sort((a, b) => {
    const vetoDiff = Number(Boolean(a.step?.audit?.hardVeto)) - Number(Boolean(b.step?.audit?.hardVeto));
    if (vetoDiff) return vetoDiff;
    const av = scoreValue(a), bv = scoreValue(b);
    const hasDiff = Number(bv != null) - Number(av != null);
    if (hasDiff) return hasDiff;
    if (av != null && bv != null && bv !== av) return bv - av;
    const effDiff = Number(Number.isFinite(b.score)) - Number(Number.isFinite(a.score));
    if (effDiff) return effDiff;
    const stDiff = (STAGE_PRIORITY[b.stage] || 0) - (STAGE_PRIORITY[a.stage] || 0);
    if (stDiff) return stDiff;
    return String(b.step?.createdAt || '').localeCompare(String(a.step?.createdAt || '')) || a.id.localeCompare(b.id);
  });
  if (!dedupeByPart) return sorted.slice(0, count);
  const seen = new Set();
  const best = sorted.filter(r => {
    const key = r.partId || '__whole__';
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  }).slice(0, count);
  if (best.length >= count) return best;
  const picked = new Set(best);
  return best.concat(sorted.filter(r => !picked.has(r)).slice(0, count - best.length));
}

function openViewSheet(row, rows) {
  const history = rows.filter(v => v.group === row.group);
  const dialog = el('dialog','af-sheet');
  dialog.setAttribute('aria-label',label(row));
  const header = el('header');
  const grid = el('div','af-sheet-grid');
  const picker = el('select');
  picker.setAttribute('aria-label',tr('查看版本','View version'));
  const close = el('button','',tr('关闭','Close'));
  close.onclick = () => dialog.close();
  const versions = history.map((v,i) => {
    const views = modelReferences(v,rows);
    const items = views.length ? views : v.items;
    const title = `V${i+1}`;
    const option = new Option(`${title} · ${items.length} ${tr('张图','images')}${Number.isFinite(v.score) ? ` · ${v.score}` : ''}`,v.id);
    option.disabled = !items.length;
    picker.add(option);
    return {id:v.id,title,score:v.score,items};
  });
  const best = versions.reduce((top,v) => v.items.length && Number.isFinite(v.score) && (!top || v.score >= top.score) ? v : top,null);
  header.append(el('strong','',label(row)),picker);
  if (best && versions.length > 1) {
    const jump = el('button','',`★ ${tr('综合最高','Best overall')} ${best.score} · ${best.title}`);
    jump.onclick = () => show(versions.indexOf(best));
    header.append(jump);
  }
  header.append(close);
  function show(index) {
    picker.selectedIndex = index;
    const {id,items} = versions[index];
    const cols = items.length === 4 ? 2 : Math.min(items.length,3);
    grid.style.gridTemplateColumns = `repeat(${cols},minmax(0,1fr))`;
    grid.style.gridTemplateRows = `repeat(${Math.ceil(items.length/cols)},minmax(0,1fr))`;
    grid.replaceChildren(...items.map((item,i) => {
      const button = el('button');
      button.append(image(item),el('span','',item.label));
      button.onclick = () => openImageZoom(items,i,{versions,selectedId:id});
      return button;
    }));
  }
  picker.onchange = () => show(picker.selectedIndex);
  show(history.indexOf(row));
  dialog.append(header,grid);
  dialog.onkeydown = e => e.stopPropagation();
  dialog.onclose = () => dialog.remove();
  document.body.append(dialog);
  dialog.showModal();
}

function gallery(items, history) {
  const grid = el('div','af-gallery');
  items.forEach((item,index) => {
    const button = el('button');
    button.title = item.label;
    button.append(image(item), el('span','',item.label));
    button.onclick = () => openImageZoom(items,index,history);
    grid.append(button);
  });
  return grid;
}

// Published artifacts can outlive the local project cache. Never promote one to a checkpoint.
function versions(data) {
  const rows = (data.steps || []).map((step,index) => {
    const items = (step.images || []).map(name => ({label:name, url:'/api/agy/trace-image?' + new URLSearchParams({
      key:data.key, id:step.id, name, projectId:data.projectId
    })}));
    if (step.reference) items.push(...(step.inputImages || []));
    return {step, id:step.id, partId:step.partId || '', stage:isInspection(step) ? 'inspect' : step.stage, score:step.score, title:`#${index+1}`, items, published:[], children:[]};
  });
  const byId = new Map(rows.map(r => [r.id,r]));
  for (const [index,p] of (data.published || []).entries()) {
    const matches = p.sha256 ? rows.filter(r => r.step?.sha256 === p.sha256 && r.stage === p.stage) : [];
    let row = matches.find(r => r.id === p.id) || (!p.id && matches.length === 1 ? matches[0] : null);
    if (!row) {
      row = {id:`published:${p.nodeId}:${p.candidateId ?? index}`, stage:p.stage, partId:p.partId || '', score:p.score,
        title:`V${p.version ?? index+1}`, items:[], published:[], children:[]};
      rows.push(row);
    }
    row.published.push(p);
    for (const [i,url] of [p.previewUrl,...(p.reviewUrls || [])].entries()) {
      if (url && !row.items.some(item => item.url === url)) row.items.push({url,label:i ? `${tr('审查','Review')} ${i}` : tr('版本预览','Preview')});
    }
  }
  for (const r of rows) {
    const ids = new Set([r.step?.parent,...(r.step?.parents || [])].filter(Boolean));
    r.hasParent = ids.size > 0;
    r.parents = [...ids].map(id => byId.get(id)).filter(parent => parent && parent !== r);
    for (const parent of r.parents) parent.children.push(r);
    r.thumbnail = r.items.find(x => x.label === 'render_iso.png') || r.items.find(x => x.label === 'render_front.png') || r.items[0];
  }
  return rows;
}

// Follow the model's own reference revision, not the latest edit of the part.
export function modelReferences(row,rows) {
  const stage = row.partId ? 'part_views' : 'whole_views';
  const matches = r => r.stage === stage && r.partId === row.partId;
  const seen = new Set();
  const queue = [row];
  let source;
  for (const r of queue) {
    if (seen.has(r)) continue;
    seen.add(r);
    if (matches(r)) { source = r; break; }
    if (r.partId !== row.partId) continue;
    if (r.step?.viewId) {
      source = rows.find(v => v.id === r.step.viewId && matches(v));
      break;
    }
    queue.push(...r.parents);
  }
  source ??= rows.find(r => matches(r) && r.step?.legacy);
  return (source?.items || []).flatMap(item => {
    const key = /^(?:ref_)?(front|left|right|back|top|bottom|iso)(?:\.png)?$/.exec(item.label)?.[1];
    return key ? [{...item,key,label:({front:tr('正视图','Front'),left:tr('左视图','Left'),right:tr('右视图','Right'),back:tr('背视图','Back'),top:tr('顶视图','Top'),bottom:tr('底视图','Bottom'),iso:tr('斜视图','Iso')})[key]}] : [];
  });
}

export function createAgentFlow(container,{onRefine,onPreview,onExport,onSettings,onChooseReference} = {}) {
  let link = document.querySelector('link[data-agent-flow]');
  if (!link) {
    link = el('link');
    link.rel = 'stylesheet';
    link.dataset.agentFlow = '';
    link.href = new URL('./agent-flow.css',import.meta.url).href;
    document.head.append(link);
  }
  container.classList.add('agent-flow');
  // Static structure only. All trace data, including filenames and part names, is plain text.
  container.innerHTML = `
    <div class="af-bar">
      <strong data-af="status"></strong><span data-af="total" class="af-live-total" hidden></span>
      <progress data-af="progress"></progress><span data-af="round"></span>
      <span data-af="activity" aria-live="polite"></span>
      <button type="button" id="ngModelSettings" data-af="settings"></button>
      <button type="button" data-af="exportTop"></button>
      <button type="button" data-af="fit"></button><button type="button" data-af="latest"></button>
      <button type="button" data-af="toggle"></button>
    </div>
    <div class="af-live-bar" data-af="liveBar" hidden></div>
    <div class="af-body">
      <div data-af="viewport"><div data-af="world"></div><div data-af="empty"></div></div>
      <aside data-af="details">
        <section data-af="settingsPanel" hidden></section>
        <div data-af="summary"></div>
        <fieldset data-af="feedback">
          <legend></legend><div data-af="lock"></div>
          <label data-af="target"><span data-af="targetLabel"></span><select data-af="targetPart"></select></label>
          <label><span data-af="partLabel"></span><select data-af="parts"></select></label>
          <input data-af="part" type="text" maxlength="200" autocomplete="off">
          <label><span data-af="messageLabel"></span><textarea data-af="message" rows="3"></textarea></label>
          <label><span data-af="endLabel"></span><select data-af="through"></select></label>
          <div data-af="route"></div><button type="button" data-af="refine"></button>
          <div data-af="notice" role="status"></div>
        </fieldset>
        <div data-af="metrics"></div>
      </aside>
    </div>`;
  const ui = Object.fromEntries([...container.querySelectorAll('[data-af]')].map(n => [n.dataset.af,n]));
  let data, identity, signature, rows = [], selected, pinned, bounds, pending, exporting = false, lastRunKey = '';
  let x = 0, y = 0, scale = 1, drag, needsFit = false, explicitEnd = false, manualView = false;
  let timings = null, clockOffsetMs = 0, tickTimer = 0;
  const nowSynced = () => Date.now() + clockOffsetMs;
  function stopLiveTick() {
    if (tickTimer) { clearInterval(tickTimer); tickTimer = 0; }
  }
  function tickLiveTimers() {
    if (!data?.running || data.ticking===false || container.hidden) { stopLiveTick(); return; }
    const now = nowSynced();
    const nodes = container.querySelectorAll('[data-af-since]');
    if (!nodes.length) { stopLiveTick(); return; }
    for (const node of nodes) {
      const since = Number(node.dataset.afSince);
      const base = Number(node.dataset.afBase || 0);
      const prefix = node.dataset.afPrefix || '';
      if (!Number.isFinite(since)) continue;
      const elapsed = Math.max(0, base + Math.max(0, now - since));
      node.textContent = prefix + formatDuration(elapsed);
    }
  }
  function syncLiveTick() {
    const hasLive = data?.running && data.ticking!==false && !container.hidden && container.querySelector('[data-af-since]');
    if (hasLive) {
      tickLiveTimers();
      if (!tickTimer) tickTimer = setInterval(tickLiveTimers, 1000);
    } else {
      stopLiveTick();
    }
  }
  function makeLiveSpan(className, prefix, sinceMs, baseMs = 0) {
    const span = el('span', className, prefix + formatDuration(Math.max(0, baseMs + Math.max(0, nowSynced() - sinceMs))));
    span.dataset.afSince = String(sinceMs);
    span.dataset.afBase = String(baseMs);
    span.dataset.afPrefix = prefix;
    return span;
  }
  const {viewport,world,details} = ui;
  const choices = new Map();
  const current = () => rows.find(r => r.id === selected);
  const latest = () => rows.findLast(r => r.step) || rows.at(-1);
  function budgetOf(r, history = null) {
    const gate = r?.step?.quality;
    if (!gate) return null;
    const peers = (history || rows.filter(v => v.group === r.group)).filter(v => v.step?.quality && runOf(v) && runOf(v) === runOf(r));
    const attempt = gate.attempt ?? 0;
    const limit = gate.limit ?? 0;
    const runAttempts = Math.max(gate.runAttempts || 0, attempt, ...peers.map(v => v.step.quality.attempt || 0), peers.length);
    const bestId = gate.bestId || r.step?.audit?.bestId || '';
    const exhausted = !gate.passed && limit > 0 && runAttempts >= limit;
    const historical = attempt > 0 && runAttempts > attempt;
    const isBest = Boolean(bestId && r.id === bestId);
    return {gate, attempt, limit, runAttempts, bestId, exhausted, historical, isBest};
  }
  function transform() {
    world.style.transform = `translate(${x}px,${y}px) scale(${scale})`;
    viewport.style.backgroundPosition = `${x}px ${y}px`;
    const spacing = scale < .5 ? 96 : 24;
    viewport.style.backgroundSize = `${spacing*scale}px ${spacing*scale}px`;
  }
  function fit() {
    if (!bounds) return;
    const w = viewport.clientWidth, h = viewport.clientHeight;
    needsFit = !w || !h;
    if (needsFit) return;
    scale = Math.max(.02,Math.min(1.1,(w-48)/bounds.width,(h-48)/bounds.height));
    x = (w-bounds.width*scale)/2;
    y = (h-bounds.height*scale)/2;
    transform();
  }
  if (!link.sheet) link.addEventListener('load',fit,{once:true});
  new ResizeObserver(() => { if (needsFit) fit(); }).observe(viewport);
  viewport.onwheel = e => {
    e.preventDefault();
    manualView = true;
    const rect = viewport.getBoundingClientRect(), ax = e.clientX-rect.left, ay = e.clientY-rect.top;
    const next = Math.max(.02,Math.min(2.5,scale*Math.exp(-e.deltaY*(e.deltaMode ? .05 : .0015))));
    x = ax-(ax-x)*next/scale;
    y = ay-(ay-y)*next/scale;
    scale = next;
    transform();
  };
  viewport.onpointerdown = e => {
    if (e.button !== 1 && (e.button !== 0 || e.target.closest('button,select'))) return;
    e.preventDefault();
    viewport.setPointerCapture(e.pointerId);
    drag = {id:e.pointerId,x:x-e.clientX,y:y-e.clientY};
  };
  viewport.onpointermove = e => {
    if (drag?.id !== e.pointerId) return;
    manualView = true;
    x = drag.x+e.clientX; y = drag.y+e.clientY;
    transform();
  };
  viewport.onlostpointercapture = () => { drag = null; };
  ui.fit.onclick = () => { manualView = false; fit(); };
  ui.latest.onclick = () => focusVersion(latest());
  function focusPos(pos) {
    if (!pos) return;
    scale = Math.min(1,viewport.clientWidth/(W+32),viewport.clientHeight/(H+32)) || 1;
    x = viewport.clientWidth/2-(pos.x+W/2)*scale;
    y = viewport.clientHeight/2-(pos.y+H/2)*scale;
    transform();
  }
  function focusVersion(r) {
    if (!r) return;
    select(r);
    if (container.clientWidth <= 650) toggle(true);
    focusPos(r);
  }
  function toggle(hidden) {
    details.hidden = hidden;
    ui.settings.setAttribute('aria-expanded',String(!hidden && !ui.settingsPanel.hidden));
    ui.toggle.setAttribute('aria-expanded',String(!hidden));
    ui.toggle.textContent = hidden ? tr('展开详情','Show details') : tr('收起详情','Hide details');
  }
  ui.toggle.onclick = () => toggle(!details.hidden);
  ui.settings.hidden = !onSettings;
  ui.exportTop.hidden = !onExport;
  const labelSettings = () => {
    ui.settings.textContent = tr('建模配置','Model settings');
    ui.exportTop.textContent = tr('⬇ 导出最高分…','⬇ Export top…');
    ui.exportTop.title = tr('直接导出最高分 FBX / GLB（未达标或并行批次未完成也可导出）','Export top-scoring FBX / GLB checkpoints even if unpassed or batch unfinished');
  };
  labelSettings();
  async function runRowExport(r, formats, noticeEl = null) {
    if (!onExport || !r || !isMeshRow(r) || exporting) return;
    exporting = true;
    ui.exportTop.disabled = true;
    const fmtText = formats.map(f => f.toUpperCase()).join(' + ');
    if (noticeEl) noticeEl.textContent = tr(`⏳ 正在导出 ${fmtText}…`, `⏳ Exporting ${fmtText}…`);
    try {
      const req = isLocalMeshRow(r)
        ? {mode: 'ids', ids: [r.id], formats, key: data?.key, projectId: data?.projectId}
        : {mode: 'published', published: r.published[0], formats};
      const out = await onExport(req);
      if (noticeEl) {
        noticeEl.textContent = out?.exportDir
          ? tr(`✓ 已导出 ${out.filename || fmtText} · ${out.exportDir}`, `✓ Exported ${out.filename || fmtText} · ${out.exportDir}`)
          : tr(`✓ 已导出 ${out?.filename || fmtText}`, `✓ Exported ${out?.filename || fmtText}`);
      }
    } catch (err) {
      if (noticeEl) noticeEl.textContent = err?.message || String(err);
    } finally {
      exporting = false;
      ui.exportTop.disabled = !rows.some(isLocalMeshRow);
    }
  }
  function openTopExportDialog() {
    if (!onExport || !rows.some(isLocalMeshRow)) return;
    const localRows = rows.filter(isLocalMeshRow);
    const uniqueParts = new Set(localRows.map(r => r.partId || '__whole__')).size;
    const dialog = el('dialog', 'af-export-dlg');
    dialog.setAttribute('aria-label', tr('导出最高分模型', 'Export top-scoring models'));
    const header = el('header');
    const closeBtn = el('button', '', tr('关闭', 'Close'));
    closeBtn.onclick = () => dialog.close();
    header.append(el('strong', '', tr('⬇ 导出最高分模型（未达标也可导出）', '⬇ Export top-scoring models (unpassed included)')), closeBtn);

    const grid = el('div', 'af-exp-grid');
    const countWrap = el('label', 'af-exp-inline');
    countWrap.append(document.createTextNode(tr('导出数量 (1-32):', 'Count (1-32):')));
    const countInput = el('input');
    countInput.type = 'number';
    countInput.min = '1';
    countInput.max = '32';
    countInput.value = String(Math.min(4, localRows.length));
    countWrap.append(countInput);

    const presets = el('div', 'af-exp-presets');
    for (const [labelTxt, val] of [[tr('前 1 个', 'Top 1'), 1], [tr('前 4 个', 'Top 4'), 4], [tr('前 8 个', 'Top 8'), 8], [tr(`全部部件 (${uniqueParts})`, `All parts (${uniqueParts})`), Math.min(32, Math.max(1, uniqueParts))]]) {
      const b = el('button', '', labelTxt);
      b.onclick = () => { countInput.value = String(Math.min(32, Math.max(1, val))); renderPreview(); };
      presets.append(b);
    }
    grid.append(countWrap, presets);

    const checks = el('div', 'af-exp-checks');
    const mkCheck = (txt, checked) => {
      const l = el('label', 'af-exp-inline');
      const inp = el('input');
      inp.type = 'checkbox';
      inp.checked = checked;
      l.append(inp, document.createTextNode(txt));
      return {label: l, input: inp};
    };
    const fbxChk = mkCheck('FBX', true);
    const glbChk = mkCheck('GLB', true);
    const dedupeChk = mkCheck(tr('按部件去重（每件取最佳）', 'Best per part first'), true);
    const vetoChk = mkCheck(tr('包含未达标 / 被否决版本', 'Include unpassed / vetoed'), true);
    checks.append(fbxChk.label, glbChk.label, dedupeChk.label, vetoChk.label);

    const listEl = el('div', 'af-exp-list');
    const footer = el('footer');
    const statusEl = el('span', 'af-exp-status', '');
    const submitBtn = el('button', 'af-exp-submit', tr('开始导出', 'Export now'));
    footer.append(statusEl, submitBtn);

    function currentFormats() {
      return [fbxChk.input.checked && 'fbx', glbChk.input.checked && 'glb'].filter(Boolean);
    }
    function renderPreview() {
      const n = Math.max(1, Math.min(32, Math.round(Number(countInput.value) || 4)));
      const formats = currentFormats();
      const picked = rankExportRows(rows, {count: n, dedupeByPart: dedupeChk.input.checked, includeVetoed: vetoChk.input.checked});
      listEl.replaceChildren();
      if (!picked.length) {
        listEl.append(el('div', 'af-exp-item', tr('没有符合条件的 3D 检查点', 'No matching 3D checkpoints')));
      } else {
        picked.forEach((r, idx) => {
          const item = el('div', 'af-exp-item');
          const sc = scoreValue(r);
          const scText = sc == null ? tr('未评分', 'Unscored') : `${sc}${Number.isFinite(r.score) ? '' : tr(' (脚本)', ' (script)')}`;
          item.append(el('span', '', `#${idx + 1} · ${label(r)} · ${r.id.slice(0, 8)}`));
          const tags = el('span', 'af-exp-tags');
          tags.append(el('span', 'af-exp-tag', scText));
          if (r.step?.quality?.passed) tags.append(el('span', 'af-exp-tag ok', tr('达标', 'Passed')));
          else tags.append(el('span', 'af-exp-tag warn', tr('未达标', 'Unpassed')));
          if (r.step?.audit?.hardVeto) tags.append(el('span', 'af-exp-tag veto', tr('否决', 'Veto')));
          item.append(tags);
          listEl.append(item);
        });
      }
      submitBtn.disabled = exporting || !picked.length || !formats.length;
      submitBtn.textContent = formats.length
        ? tr(`导出 ${picked.length} 个模型 (${formats.map(f => f.toUpperCase()).join(' + ')})`, `Export ${picked.length} (${formats.map(f => f.toUpperCase()).join(' + ')})`)
        : tr('请至少勾选一种格式', 'Select at least one format');
    }

    for (const inp of [countInput, fbxChk.input, glbChk.input, dedupeChk.input, vetoChk.input]) {
      inp.oninput = inp.onchange = renderPreview;
    }
    submitBtn.onclick = async () => {
      const formats = currentFormats();
      const count = Math.max(1, Math.min(32, Math.round(Number(countInput.value) || 4)));
      if (!formats.length || exporting) return;
      exporting = true;
      submitBtn.disabled = true;
      statusEl.textContent = tr('⏳ 正在打包并转换模型，请稍候…', '⏳ Packaging & converting models…');
      try {
        const out = await onExport({
          mode: 'top_n',
          count,
          dedupeByPart: dedupeChk.input.checked,
          includeVetoed: vetoChk.input.checked,
          formats,
          key: data?.key,
          projectId: data?.projectId,
        });
        statusEl.textContent = out?.exportDir
          ? tr(`✓ 已导出 ${out.count || count} 个模型 → ${out.exportDir}`, `✓ Exported ${out.count || count} → ${out.exportDir}`)
          : tr('✓ 导出完成', '✓ Export complete');
        setTimeout(() => dialog.close(), 700);
      } catch (err) {
        statusEl.textContent = err?.message || String(err);
      } finally {
        exporting = false;
        ui.exportTop.disabled = !rows.some(isLocalMeshRow);
        renderPreview();
      }
    };

    renderPreview();
    dialog.append(header, grid, checks, listEl, footer);
    dialog.onkeydown = e => e.stopPropagation();
    dialog.onclose = () => dialog.remove();
    document.body.append(dialog);
    dialog.showModal();
  }
  ui.exportTop.onclick = openTopExportDialog;
  function syncSettings() {
    const open = !ui.settingsPanel.hidden;
    ui.settings.setAttribute('aria-expanded',String(open && !details.hidden));
    if (open) onSettings(ui.settingsPanel,Boolean(data?.busy || data?.running));
    else ui.settingsPanel.replaceChildren();
  }
  ui.settings.onclick = () => {
    ui.settingsPanel.hidden = !details.hidden && !ui.settingsPanel.hidden;
    toggle(false);
    syncSettings();
    details.scrollTop = 0;
  };
  function select(r) {
    pinned = true;
    choices.set(r.group,r.id);
    toggle(false);
    if (selected === r.id) return;
    selected = r.id;
    draw(true);
  }
  function draw(reset) {
    const chosen = current();
    const workingNow=data.running && data.ticking!==false;
    const parallel=workingNow ? data.parallel : null;
    const nodes=workingNow && Array.isArray(data.activeNodes) ? data.activeNodes : [];
    const {source,right,height,cards,edges,progress,working} = layout(rows,chosen,choices,parallel,nodes);
    timings = computeTraceTimings(rows, data.parallel, {
      running: Boolean(workingNow),
      startedAt: data.startedAt,
      activeNodes: nodes,
      nowMs: nowSynced(),
      inferDurations: !Number.isFinite(data.activeMs),
    });
    bounds = {width:right+W+(chosen || data.running ? DX : 0),height};
    const svg = document.createElementNS('http://www.w3.org/2000/svg','svg');
    svg.setAttribute('width',bounds.width);
    svg.setAttribute('height',height);
    world.replaceChildren(svg);
    function edge(a,b,active,runningEdge = false) {
      const path = document.createElementNS(svg.namespaceURI,'path');
      const sx = a.x+W, sy = a.y+H/2, ey = b.y+H/2;
      if (b.x-a.x !== DX) {
        // Skip occupied columns via a gutter, not through unrelated cards.
        const back = b.x <= a.x;
        const gutter = back ? -12 : height+12;
        path.setAttribute('d',`M${sx} ${sy} h16 V${gutter} H${b.x-16} V${ey} H${b.x}`);
        if (back) path.classList.add('af-return');
      } else path.setAttribute('d',`M${sx} ${sy} C${sx+30} ${sy},${b.x-30} ${ey},${b.x} ${ey}`);
      path.dataset.from = a.id ?? 'input';
      path.dataset.to = b.id ?? 'output';
      if (active) path.classList.add('af-active');
      if (runningEdge) path.classList.add('af-running-edge');
      svg.append(path);
    }
    function card(pos,kind,title,thumb,caption,click) {
      const versioned = kind === 'step' || kind === 'published';
      const box = el(click && !versioned ? 'button' : 'div','af-card');
      box.dataset.af = kind;
      box.style.left = `${pos.x}px`; box.style.top = `${pos.y}px`;
      const face = versioned ? el('button','af-face') : box;
      if (versioned) box.append(face);
      face.append(el('strong','',title),thumb ? image(thumb) : el('span','af-placeholder','—'),el('span','',caption));
      if (click) box.onclick = click;
      world.append(box);
      return box;
    }
    const input = {url:data.sourceUrl,label:data.sourceName || tr('参考图','Reference')};
    const choose = !input.url && onChooseReference;
    card(source,'input',tr('输入','Input'),input.url && input,choose ? tr('选择参考图','Choose reference') : input.label,
      input.url ? () => openImageZoom([input]) : choose);
    for (const {a,b,active} of edges) edge(a,b,active);
    const boxes = new Map();
    for (const {current:r,history} of cards) {
      const title = label(r);
      const suffix = r.published.length ? tr('已发布','Published') : r.step?.round != null ? `${tr('轮次','Round')} ${r.step.round}` : '';
      const info = budgetOf(r,history);
      const gate = info?.gate;
      const waivedTag = gate?.waiverApplied || r.step?.audit?.waiverApplied ? tr(' · 豁免',' · Waived') : '';
      const vetoTag = r.step?.audit?.hardVeto ? tr(' · 否决',' · Veto') : '';
      const bestTag = info?.isBest && info.runAttempts > 1 ? tr('★','★') : '';
      const attemptText = info ? (info.historical
        ? tr(`第${info.attempt}次(已用${info.runAttempts}/${info.limit})`,`#${info.attempt} (${info.runAttempts}/${info.limit})`)
        : `${tr('尝试','Try')} ${info.attempt}/${info.limit}`) : '';
      const vg = r.step?.viewGate;
      const viewCaption = vg?.needsViewRepair
        ? tr(`⚠ 闭合 ${vg.closureErrorPct ?? '—'}% · 需修图`, `⚠ Closure ${vg.closureErrorPct ?? '—'}% · Repair`)
        : vg?.closureErrorPct != null
          ? tr(`${r.items.length} 张图 · 闭合 ${vg.closureErrorPct}%`, `${r.items.length} imgs · Closure ${vg.closureErrorPct}%`)
          : tr(`${r.items.length} 张图`,`${r.items.length} images`);
      const surfTag = surfaceBadge(r.step?.surfaceType,r.stage);
      const caption = gate ? `${gate.passed ? '✓' : info.exhausted ? '⏸' : '↻'} ${r.score ?? '—'}/${gate.target}${bestTag}${waivedTag}${vetoTag} · ${attemptText}` : r.step?.reference ? tr('画布输入','Canvas input') : r.stage==='bom' ? tr(`${r.step?.parts?.length || 0} 个部件`,`${r.step?.parts?.length || 0} parts`) :
        ['part_design','part_views','whole_views'].includes(r.stage) ? viewCaption :
        ['tripo_mesh','tripo_retexture'].includes(r.stage) ? [surfTag || stageName(r.stage), suffix].filter(Boolean).join(' · ') :
        `${tr('评分','Score')} ${r.score ?? '—'}   ${suffix}`;
      const box = card(r,r.step ? 'step' : 'published',title,r.thumbnail,caption,() => select(r));
      if (r.stage==='bom' && !r.thumbnail) box.querySelector('.af-placeholder').textContent = r.step?.parts?.slice(0,4).map(p=>p.name).join('\n') || '—';
      if (isViews(r) && r.items.length) {
        const expand = el('button','af-expand-views',tr('⛶ 全部视图','⛶ All views'));
        expand.dataset.af = 'allViews';
        expand.onclick = event => { event.stopPropagation(); openViewSheet(r,rows); };
        box.append(expand);
      } else if (onExport && isMeshRow(r)) {
        const expBtn = el('button','af-card-export',tr('⬇ 导出','⬇ Export'));
        expBtn.dataset.af = 'cardExport';
        expBtn.title = tr('直接导出当前版本（FBX + GLB，不达标也可导出）','Export this version (FBX + GLB, works even if unpassed)');
        expBtn.onclick = event => { event.stopPropagation(); void runRowExport(r, ['fbx', 'glb']); };
        box.append(expBtn);
      }
      boxes.set(r,box);
      box.dataset.id = r.id;
      box.dataset.stage = r.stage;
      if (r.partId) box.dataset.partId = r.partId;
      const nodeMs = timings.stepMs.get(r.id);
      const totalGroupMs = timings.groupMs.get(r.group);
      if (nodeMs != null || totalGroupMs != null) {
        const durText = history.length > 1 && totalGroupMs != null && totalGroupMs > (nodeMs || 0)
          ? `⏱ ${nodeMs != null ? formatDuration(nodeMs) : '—'} · ${tr('共','∑')}${formatDuration(totalGroupMs)}`
          : `⏱ ${formatDuration(nodeMs ?? totalGroupMs)}`;
        const durPill = el('span','af-duration',durText);
        durPill.title = tr('本版耗时 / 该节点全部重试累计耗时','Version duration / cumulative node duration');
        box.append(durPill);
      }
      const controls = el('div','af-versions');
      controls.onclick = e => e.stopPropagation();
      const picker = el('select');
      picker.dataset.af = 'version';
      picker.setAttribute('aria-label',`${title} · ${tr('版本','Version')}`);
      const index = history.indexOf(r);
      for (const [i,v] of history.entries()) {
        const vi = budgetOf(v,history);
        const vTag = vi ? ` · ${v.score ?? '—'}${vi.isBest ? '★' : ''} (${vi.attempt}/${vi.limit})` : '';
        picker.add(new Option(`V${i+1} / ${history.length}${vTag} · ${v.title} · ${v.id}`,v.id));
      }
      picker.selectedIndex = index;
      picker.onchange = () => select(history[picker.selectedIndex]);
      if (index >= 0 && index < history.length - 1) {
        box.dataset.staleVersion = 'true';
        const latestRow = history.at(-1);
        const newerBtn = el('button','af-newer',tr(`有新版 V${history.length}`,`Newer V${history.length}`));
        newerBtn.title = tr('当前正在查看历史版本，点击切换至最新版本','Viewing older version; click to jump to latest');
        newerBtn.onclick = e => { e.stopPropagation(); select(latestRow); };
        box.append(newerBtn);
      }
      function arrow(delta,key,text,hint) {
        const button = el('button','',text);
        button.dataset.af = key;
        button.title = hint;
        button.setAttribute('aria-label',hint);
        button.disabled = !history[index+delta];
        button.onclick = () => select(history[index+delta]);
        return button;
      }
      controls.append(arrow(-1,'prev','‹',tr('上一版本','Previous version')),picker,
        arrow(1,'next','›',tr('下一版本','Next version')));
      box.append(controls);
      box.title = `${title} · ${r.id}`;
      box.setAttribute('aria-pressed',String(r === chosen));
      box.querySelector('.af-face').setAttribute('aria-pressed',String(r === chosen));
      if (r.id === data.selectedId) box.dataset.agentSelected = 'true';
    }
    if (chosen) {
      const output = {x:right+DX,y:chosen.y};
      edge(chosen,output,true);
      card(output,'output',tr('选中产物','Selected output'),chosen.thumbnail,`${chosen.title} · ${stageName(chosen.stage)}`,
        chosen.thumbnail && (() => isViews(chosen) ? openViewSheet(chosen,rows) :
          openImageZoom(chosen.items,chosen.items.indexOf(chosen.thumbnail),zoomHistory(chosen,rows))));
    }
    const statuses = {queued:tr('排队中','Queued'),running:tr('工作中','Working'),completed:tr('已完成','Completed'),failed:tr('失败','Failed')};
    const activeFocusTargets = new Map();
    const laneMeta = new Map();
    for (const {current:r} of cards) {
      const key = r.partId || '__main__';
      const cur = laneMeta.get(key);
      if (!cur || r.x < cur.minX) laneMeta.set(key, {minX: r.x, y: r.y, name: r.step?.partName || r.partId || tr('整机主干','Whole asset')});
    }
    for (const {job,head,base,y} of progress) {
      const key = job.partId || '__main__';
      const branchInfo = timings.branches.get(key);
      const stageTag = job.activeStage ? stageName(job.activeStage) : '';
      const roleTag = job.activeRole ? roleName(job.activeRole) : '';
      const workLabel = job.status === 'running'
        ? [stageTag, roleTag || statuses.running].filter(Boolean).join(' · ')
        : statuses[job.status];
      let box = boxes.get(head);
      const needsNextStageCard = Boolean(job.status === 'running' && head && job.activeStage && job.activeStage !== head.stage);
      if (box) {
        const pill = el('span','af-job');
        if (job.status === 'running') {
          pill.append(el('i','af-dot'));
          const since = branchInfo?.stageSinceMs ?? branchInfo?.startedAtMs;
          if (since != null && !needsNextStageCard) {
            pill.append(makeLiveSpan('af-job-live', `${workLabel} `, since, 0));
          } else {
            pill.append(document.createTextNode(needsNextStageCard ? `${tr('推进至','Next: ')}${stageTag}` : workLabel));
          }
          if (!needsNextStageCard) {
            box.dataset.working = 'true';
            activeFocusTargets.set(key, {pos: head, row: head});
          }
        } else {
          pill.textContent = workLabel;
        }
        box.append(pill);
        if (!needsNextStageCard) box.dataset.status = job.status;
      } else if (!head) {
        const pos = {id:`worker:${job.runId}`,x:base.x+DX,y};
        edge(base,pos,job.status==='running',job.status==='running');
        box = card(pos,'worker',job.partName || job.partId,null,workLabel);
        box.dataset.partId = job.partId;
        box.dataset.status = job.status;
        if (job.status === 'running') {
          box.dataset.working = 'true';
          const since = branchInfo?.stageSinceMs ?? branchInfo?.startedAtMs;
          if (since != null) box.querySelector('.af-placeholder').replaceChildren(makeLiveSpan('af-live-clock', '⏱ ', since, 0));
          activeFocusTargets.set(key, {pos, row: null});
        }
        if (!laneMeta.has(key)) laneMeta.set(key, {minX: pos.x, y, name: job.partName || job.partId});
      } else continue;
      if (needsNextStageCard) {
        const nextPos = {id:`worker-stage:${job.runId}`, x:head.x+DX, y};
        const occupied = Array.from(world.querySelectorAll('.af-card'));
        while (occupied.some(n => parseInt(n.style.left,10) === nextPos.x && Math.abs(parseInt(n.style.top,10)-nextPos.y)<DY)) nextPos.x += DX;
        bounds.width = Math.max(bounds.width, nextPos.x+W+DX);
        svg.setAttribute('width', bounds.width);
        edge(head, nextPos, true, true);
        const liveCard = card(nextPos,'worker',`${stageTag} · ${job.partName || job.partId}`,null,roleTag || tr('执行中','Running'));
        liveCard.dataset.partId = job.partId;
        liveCard.dataset.stage = job.activeStage;
        liveCard.dataset.status = 'running';
        liveCard.dataset.working = 'true';
        const since = branchInfo?.stageSinceMs ?? branchInfo?.startedAtMs;
        if (since != null) liveCard.querySelector('.af-placeholder').replaceChildren(makeLiveSpan('af-live-clock', '⏱ ', since, 0));
        activeFocusTargets.set(key, {pos: nextPos, row: null});
      }
    }
    for (const {node,head,origin,pos} of working) {
      const key=node.partId || '__main__';
      if (activeFocusTargets.has(key)) continue;
      const name=node.partName || node.partId || tr('整模','Whole asset');
      const stage=stageName(node.stage), role=roleName(node.role) || statuses.running;
      const since=timings.branches.get(key)?.stageSinceMs;
      let box=boxes.get(head);
      if (box) {
        const pill=el('span','af-job');
        pill.append(el('i','af-dot'),since!=null ? makeLiveSpan('af-job-live',role+' ',since) : role);
        box.append(pill);
      } else {
        if (origin) edge(origin,pos,true,true);
        box=card(pos,'worker',stage+' · '+name,null,role);
        box.dataset.partId=node.partId || '';
        box.dataset.stage=node.stage;
        box.title=[name,stage,role].join(' · ');
        if (since!=null) box.querySelector('.af-placeholder').replaceChildren(makeLiveSpan('af-live-clock','⏱ ',since));
        if (!laneMeta.has(key)) laneMeta.set(key,{minX:pos.x,y:pos.y,name});
      }
      box.dataset.status='running';
      box.dataset.working='true';
      activeFocusTargets.set(key,{pos:head || pos,row:head});
    }
    if (workingNow && !working.length && !parallel?.parts?.length) {
      const visible = [...boxes.keys()];
      const origin = (data.runId && rows.findLast(r => boxes.has(r) && runOf(r) === data.runId && !isInspection(r.step))) ||
        visible.find(r => r.id === data.baseId) || visible.find(r => r.id === data.selectedId) || source;
      const live = {id:'working', x:origin.x+DX, y:origin.y};
      const occupied = Array.from(world.querySelectorAll('.af-card'));
      while (occupied.some(n => parseInt(n.style.left,10) === live.x && Math.abs(parseInt(n.style.top,10)-live.y)<DY)) live.y += DY;
      bounds.height = Math.max(bounds.height, live.y+H);
      bounds.width = Math.max(bounds.width, live.x+W+40);
      svg.setAttribute('width',bounds.width);
      svg.setAttribute('height',bounds.height);
      edge(origin,live,true,true);
      const mainInfo = timings.branches.get('__main__');
      const liveTitle = mainInfo?.activeStage
        ? `${stageName(mainInfo.activeStage)} · ${roleName(mainInfo.activeRole) || tr('执行中','Working')}`
        : tr('Agent 执行中','Agent working');
      const node = card(live,'working',liveTitle,null, data.activity || tr('等待产物','Awaiting build'));
      node.dataset.working = 'true';
      const placeholder = node.querySelector('.af-placeholder');
      placeholder.replaceChildren();
      if (data.round) placeholder.append(el('div','af-live-round',`${tr('第','Round ')}${data.round}${tr(' 轮','')}`));
      const since = mainInfo?.stageSinceMs ?? mainInfo?.startedAtMs ?? timings.runStartMs;
      if (since != null) placeholder.append(makeLiveSpan('af-live-clock', '⏱ ', since, 0));
      else if (!data.round) placeholder.textContent = '…';
      activeFocusTargets.set('__main__', {pos: live, row: null});
    }
    // Render compact branch summary & elapsed-time header bars in each lane's top gutter.
    for (const [key, meta] of laneMeta) {
      if (key === '__main__' && laneMeta.size > 1) continue;
      const b = timings.branches.get(key);
      if (!b || (!b.completedMs && b.status !== 'running' && b.status !== 'queued')) continue;
      const bar = el('div','af-lane-bar');
      bar.dataset.af = 'laneTimer';
      bar.dataset.partId = b.partId;
      bar.dataset.status = b.status;
      bar.style.left = `${meta.minX}px`;
      bar.style.top = `${meta.y - 26}px`;
      bar.append(el('i','af-dot'), el('strong','',b.partName || meta.name));
      if (b.status === 'running') {
        const activeText = [b.activeStage ? stageName(b.activeStage) : '', roleName(b.activeRole)].filter(Boolean).join('·');
        if (activeText) bar.append(el('span','af-lane-stage',activeText));
        if (b.startedAtMs != null) {
          bar.append(makeLiveSpan('af-lane-time', `${tr('分支已用','Branch')} `, b.startedAtMs, 0));
        } else if (b.stageSinceMs != null) {
          bar.append(makeLiveSpan('af-lane-time', `${tr('分支已用','Branch')} `, b.stageSinceMs, b.completedMs));
        }
      } else if (b.completedMs > 0) {
        bar.append(el('span','af-lane-time',`${tr('分支总用时','Branch total')} ${formatDuration(b.completedMs)}`));
      } else if (b.status === 'queued') {
        bar.append(el('span','af-lane-time',tr('排队等待中','Queued')));
      }
      world.append(bar);
    }
    // Render clickable top-bar live working banner so users immediately know which nodes are working.
    const activeItems = timings.activeList;
    ui.liveBar.replaceChildren();
    ui.liveBar.hidden = !activeItems.length;
    if (!ui.liveBar.hidden) {
      const lead = el('span','af-live-lead');
      lead.append(el('i','af-dot'), document.createTextNode(tr('正在工作：','Working now:')));
      ui.liveBar.append(lead);
      for (const item of activeItems) {
        const key = item.partId || '__main__';
        const chip = el('button','af-live-chip');
        chip.dataset.af = 'workingChip';
        chip.dataset.partId = item.partId;
        chip.dataset.stage = item.stage;
        chip.append(el('i','af-dot'));
        const namePart = item.partName || item.partId || (item.stage==='scheduler' ? tr('主控','Master') : tr('整模','Whole asset'));
        const stagePart = item.stage && item.stage!=='scheduler' ? ` · ${stageName(item.stage)}` : '';
        const rolePart = item.role ? ` (${roleName(item.role)})` : '';
        chip.append(el('span','',`${namePart}${stagePart}${rolePart}`));
        const since = item.stageSinceMs ?? item.startedAtMs;
        if (since != null) chip.append(makeLiveSpan('af-chip-time', ' ', since, 0));
        chip.title = tr('点击定位到该正在工作的节点','Click to focus this running node')+' · '+namePart+stagePart;
        chip.onclick = () => {
          const target = activeFocusTargets.get(key);
          if (target?.row) focusVersion(target.row);
          else if (target?.pos) { manualView=true; focusPos(target.pos); }
        };
        ui.liveBar.append(chip);
      }
    }
    ui.latest.disabled = !rows.length;
    ui.exportTop.disabled = !onExport || exporting || !rows.some(isLocalMeshRow);
    ui.empty.hidden = !!rows.length;
    showDetails(chosen,reset);
    syncLiveTick();
  }

  function showDetails(r,reset) {
    const {summary,metrics,feedback} = ui;
    summary.replaceChildren(); metrics.replaceChildren();
    const s = r?.step;
    feedback.hidden = !editable(r);
    feedback.disabled = feedback.hidden;
    if (reset) {
      details.scrollTop = 0;
      ui.message.value = ui.part.value = ui.notice.textContent = '';
      explicitEnd = false;
    }
    if (!r) return;
    const history = rows.filter(v => v.group === r.group);
    const index = history.indexOf(r);
    const best = history.reduce((top,v) => Number.isFinite(v.score) && (!top || v.score >= top.score) ? v : top, null);
    summary.append(el('h3','',`V${index+1} · ${label(r)} · ${tr('综合分','Overall')} ${r.score ?? '—'}`));
    if (history.length > 1) {
      const bar = el('div','af-versions');
      const picker = el('select');
      picker.dataset.af = 'detailVersion';
      picker.setAttribute('aria-label',tr('查看版本','View version'));
      history.forEach((v,i) => picker.add(new Option(`V${i+1} / ${history.length} · ${v.score ?? '—'}${best === v ? ' ★' : ''} · ${v.title}`,v.id)));
      picker.selectedIndex = index;
      picker.onchange = () => select(history[picker.selectedIndex]);
      const arrow = delta => {
        const button = el('button','',delta < 0 ? '‹' : '›');
        button.title = delta < 0 ? tr('上一版本','Previous version') : tr('下一版本','Next version');
        button.disabled = !history[index+delta];
        button.onclick = () => select(history[index+delta]);
        return button;
      };
      bar.append(arrow(-1),picker,arrow(1));
      summary.append(bar);
      if (best) {
        const jump = el('button','af-best-score',`★ ${tr('综合最高','Best overall')} ${best.score} · V${history.indexOf(best)+1}`);
        jump.dataset.af = 'overallBest';
        jump.onclick = () => select(best);
        summary.append(jump);
      }
    }
    // Keep card numbering even if some revisions have no previewable mesh.
    const meshHistory = () => history.map((v,i) => ({id:v.id,version:i+1,score:v.score,stage:v.stage,partId:v.partId,
      step:v.step, published:v.published[0], items:v.items, references:modelReferences(v,rows)}))
      .filter(v => v.published || v.step?.sha256);
    if (!s) summary.append(el('p','af-warning',tr('仅有发布版本，本地检查点不可用，无法从此继续。','Published version only. No local checkpoint to resume from.')));
    else summary.append(el('p','af-muted',[s.id,s.createdAt,s.action].filter(Boolean).join(' · ')));
    if (timings) {
      const nodeMs = timings.stepMs.get(r.id);
      const groupTotalMs = timings.groupMs.get(r.group);
      const branch = timings.branches.get(r.partId || '__main__');
      const reviewing = branch?.status==='running' && branch.headId===r.id && branch.activeStage===r.stage;
      const parts = [];
      if (nodeMs != null) parts.push(`${tr('本版','Version')} ${formatDuration(nodeMs)}`);
      if (groupTotalMs != null && history.length > 1) parts.push(`${tr('节点累计','Node total')} ${formatDuration(groupTotalMs)}`);
      if (branch?.completedMs > 0) parts.push(`${tr('分支已累计','Branch')} ${formatDuration(branch.completedMs)}`);
      if (parts.length || reviewing) {
        const line = el('p','af-timing-line');
        line.append(document.createTextNode(`⏱ ${parts.join(' · ')}`));
        if (reviewing) {
          const since = branch.stageSinceMs ?? branch.startedAtMs;
          if (since != null) {
            if (parts.length) line.append(document.createTextNode(' · '));
            line.append(makeLiveSpan('af-timing-live', (roleName(branch.activeRole) || tr('正在进行','Running'))+' ', since));
          }
        }
        summary.append(line);
      }
    }
    if (s?.summary) summary.append(el('p','',s.summary));
    if (s?.quality) {
      const info = budgetOf(r);
      const {target,attempt,limit,passed,bestScore,agentScore,waiverApplied} = s.quality;
      const pendingAudit = Boolean(agentScore == null && s.audit?.vetoReasons?.includes('missing_required_audit'));
      const status = passed ? (waiverApplied ? tr('微透视豁免达标','Passed via waiver') : tr('已达标','Passed')) : pendingAudit ? tr('待盲审','Pending audit') : info.exhausted ? tr('未达标，已暂停','Limit reached · paused') : tr('未达标，需重试','Retry required');
      const trackInfo = agentScore != null
        ? ` · ${tr('脚本','Script')} ${s.scriptScore ?? r.score ?? '—'} + ${tr('盲审','Blind')} ${agentScore}`
        : (pendingAudit && s.scriptScore != null ? ` · ${tr('脚本','Script')} ${s.scriptScore} (${tr('待盲审','Pending audit')})` : '');
      const budgetInfo = info.historical
        ? tr(`本版第 ${attempt} 次（本轮累计已用 ${info.runAttempts}/${limit}）`,`Attempt #${attempt} (${info.runAttempts}/${limit} used this run)`)
        : `${tr('尝试','Try')} ${attempt}/${limit}`;
      summary.append(el('p',passed ? '' : 'af-warning',`${status} · ${tr('目标','Target')} ${target}${trackInfo} · ${budgetInfo} · ${tr('本轮最佳','Run best')} ${bestScore ?? '—'}${info.isBest ? tr('（当前即最佳）',' (best)') : ''}`));
      const groupRows = rows.filter(v => v.group === r.group);
      const latestRow = groupRows.at(-1);
      const bestRow = info.bestId && info.bestId !== r.id ? groupRows.find(v => v.id === info.bestId) : null;
      if (bestRow || (latestRow && latestRow.id !== r.id)) {
        const jumpRow = el('div','af-jump-row');
        if (bestRow) {
          const b = el('button','',tr(`查看本轮最佳 (${bestRow.title})`,`Jump to best (${bestRow.title})`));
          b.dataset.af = 'jumpBest';
          b.onclick = () => select(bestRow);
          jumpRow.append(b);
        }
        if (latestRow && latestRow.id !== r.id && latestRow.id !== bestRow?.id) {
          const b = el('button','',tr(`查看最新版 (${latestRow.title})`,`Jump to latest (${latestRow.title})`));
          b.dataset.af = 'jumpLatest';
          b.onclick = () => select(latestRow);
          jumpRow.append(b);
        }
        if (jumpRow.childNodes.length) summary.append(jumpRow);
      }
    }
    if (s?.viewGate) {
      const vg = s.viewGate;
      const trusted = vg.trustedGeometryViews?.length ? vg.trustedGeometryViews.join(', ') : tr('无','none');
      summary.append(el('p',vg.needsViewRepair ? 'af-warning' : 'af-muted',
        `${tr('蓝图预检','View gate')}: ${vg.needsViewRepair ? tr('存在闭合/视角冲突，需修图','Conflict detected · repair needed') : tr('通过','OK')} · ${tr('闭合误差','Closure')} ${vg.closureErrorPct ?? '—'}% · ${tr('可信视图','Trusted')} [${trusted}]`));
    }
    if (s?.metricRulers?.dimensions?.length === 3) {
      const dims = s.metricRulers.dimensions.map(v => v == null ? '—' : Number(v).toFixed(2)).join(' × ');
      summary.append(el('p','af-muted',`${tr('公制标尺包络','Metric envelope')}: ${dims} m (${s.metricRulers.originMode || 'bottom_center'} · ${s.metricRulers.scaleSource || 'estimated'})`));
    }
    if (s?.audit) {
      const {rolledBack,rotate,bestId,critique,rubric,hardVeto,vetoReasons} = s.audit;
      if (rolledBack) summary.append(el('p','af-warning',tr(`已回滚到最佳版本 ${bestId.slice(0,8)}`,`Rolled back to best ${bestId.slice(0,8)}`)));
      if (hardVeto && vetoReasons?.length) summary.append(el('p','af-warning',`${tr('硬性否决','Hard veto')}: ${vetoReasons.join(', ')}`));
      if (rubric) summary.append(el('p','af-muted',`${tr('盲审分项','Blind rubric')}: ${Object.entries(rubric).map(([k,v])=>`${k} ${v}/10`).join(' · ')}`));
      if (rotate) summary.append(el('p','af-muted',tr('连续两次未提升，下次返工使用新会话。','Two repairs without improvement. Next repair starts fresh.')));
      summary.append(el('h4','',tr('独立审核','Independent review')),el('p','',critique));
    }
    if (s?.reference) summary.append(el('p','af-muted',tr('画布参考输入，不是 Agent 生成的版本。','Canvas reference input, not an Agent build.')));
    else if (s?.legacy) summary.append(el('p','af-muted',tr('旧工作区参考图，未记录生成历史。','Legacy reference images without generation history.')));
    if (isInspection(s)) {
      summary.append(el('p','af-warning',r.parents.length
        ? tr('检查记录只读。如需改进，请选择关联的父版本。','Read-only inspection. Select its parent version to refine.')
        : tr('检查记录只读，未找到关联的父版本。','Read-only inspection. Parent version unavailable.')));
    } else if (s?.mirroredFrom) {
      summary.append(el('p','af-warning',tr('镜像派生件只读。如需修改，请选择主侧源部件修订后自动同步镜像。','Read-only mirrored part. Select and refine its primary source part instead.')));
    } else if (s && (s.readOnly || r.stage === 'final')) summary.append(el('p','af-warning',tr('只读记录','Read-only record')));
    for (const parent of r.parents) {
      const button = el('button','',`${tr('选择父版本','Select parent')} ${parent.title} · ${label(parent)}`);
      button.dataset.af = 'parent';
      button.dataset.parentId = parent.id;
      button.onclick = () => focusVersion(parent);
      summary.append(button);
    }
    for (const p of r.published) {
      const button = el('button','',`${tr('预览发布版本','Preview published version')} V${p.version ?? ''}`);
      button.dataset.af = 'preview';
      button.disabled = !onPreview;
      button.onclick = () => {
        const references = new Map();
        for (const row of rows) for (const candidate of row.published) {
          if (candidate.nodeId === p.nodeId) references.set(candidate.candidateId,modelReferences(row,rows));
        }
        onPreview?.({nodeId:p.nodeId,candidateId:p.candidateId,stage:p.stage,references,history:meshHistory(),selectedId:r.id});
      };
      summary.append(button);
    }
    if (s?.surfaceType) {
      summary.append(el('p','af-muted',`${surfaceBadge(s.surfaceType,r.stage)}${s.tripoModelId ? ` · ${s.tripoModelId.slice(0,8)}` : ''}`));
    }
    if (!r.published.length && s?.sha256 && ['clay','coloring','material','tripo_mesh','tripo_retexture','assembly','final','lowpoly'].includes(r.stage)) {
      const inspect = el('button','',tr('预览此版 3D','Preview 3D checkpoint'));
      inspect.dataset.af='mesh';
      inspect.disabled=!onPreview;
      inspect.onclick=()=>onPreview?.({step:s,stage:r.stage,items:r.items,references:modelReferences(r,rows),history:meshHistory(),selectedId:r.id});
      summary.append(inspect);
    }
    if (onExport && isMeshRow(r)) {
      const expBox = el('div','af-export-box');
      expBox.append(el('div','af-export-head',tr('导出当前节点版本（未达标也可直接导出）','Export this checkpoint (works even if unpassed)')));
      const expRow = el('div','af-export-row');
      const expNotice = el('div','af-export-notice','');
      expNotice.dataset.af = 'exportNotice';
      for (const [afKey, txt, fmts] of [
        ['exportFbx', '⬇ FBX', ['fbx']],
        ['exportGlb', '⬇ GLB', ['glb']],
        ['exportBoth', '⬇ FBX+GLB', ['fbx', 'glb']],
      ]) {
        const b = el('button','',txt);
        b.dataset.af = afKey;
        b.onclick = () => void runRowExport(r, fmts, expNotice);
        expRow.append(b);
      }
      expBox.append(expRow, expNotice);
      summary.append(expBox);
    }
    if (isViews(r) && r.items.length) {
      const expand = el('button','',tr('⛶ 同屏查看全部视图','⛶ Inspect all views'));
      expand.onclick = () => openViewSheet(r,rows);
      summary.append(expand);
    }
    if (r.items.length) summary.append(gallery(r.items,zoomHistory(r,rows)));
    if (!s) return;
    const names = new Set();
    metrics.append(el('h4','',tr('诊断与指标','Diagnostics')),
      el('p','',`${tr('面数','Faces')} ${s.faces ?? '—'} · ${tr('缺失边线','Missing edges')} ${s.missing == null ? '—' : s.missing+'%'}`));
    if (s.topologyStats) {
      const t = s.topologyStats;
      const quadOk = t.ngonFaces === 0 && t.quadFaces >= t.faces * .95;
      const modeTag = s.stage === 'lowpoly' && s.topology === 'quad' ? `${tr('四边低模','Quad low-poly')} · ` : '';
      const topoLine = el('p','af-topo',`${modeTag}${tr('四边面','Quads')} ${t.quadPct}% · ${tr('四边','Q')} ${t.quadFaces} / ${tr('三角','T')} ${t.triFaces} / N-gon ${t.ngonFaces}`);
      topoLine.dataset.state = quadOk ? 'ok' : 'warn';
      metrics.append(topoLine);
    }
    for (const warning of s.warnings || []) metrics.append(el('p','af-warning',warning));
    for (const [list,key,label] of [[s.geometry,'review_edge_pct',tr('边线待查','Review edges')],[s.color,'color_outlier_pct',tr('颜色偏差','Color outliers')]]) {
      for (const issue of list || []) {
        names.add(issue.name);
        const line = el('button','af-issue',`${issue.name} · ${issue.view} · ${label} ${issue[key]}%`);
        if (issue.bbox) line.append(el('small','',`BBox: ${JSON.stringify(issue.bbox)}`));
        line.onclick = () => {
          if (feedback.disabled) return;
          ui.parts.value = ui.part.value = issue.name;
          ui.message.focus();
        };
        metrics.append(line);
      }
    }
    if (s.projection != null) {
      const p = s.projection;
      const cov = Number(p.covered_texels) || 0;
      const projPct = cov ? ((Number(p.projected_texels) || 0) / cov * 100).toFixed(1) : null;
      const xferPct = cov && Number.isFinite(p.transferred_texels) ? (p.transferred_texels / cov * 100).toFixed(1) : null;
      const syn = Array.isArray(p.synthesized_views) && p.synthesized_views.length ? ` · ${tr('镜像补投','Mirrored')}: ${p.synthesized_views.join(', ')}` : '';
      const projText = projPct != null
        ? `${tr('直接投影覆盖','Direct projection')} ${projPct}%${xferPct != null ? ` · ${tr('3D结构色彩迁移','3D color transfer')} ${xferPct}%` : ''}${syn}`
        : JSON.stringify(p);
      metrics.append(el('h4','',tr('投影与上色覆盖','Projection & color fill')),el('p','af-muted',projText));
    }
    const hasPartTopo = (s.parts || []).some(p => p.faces != null && p.quadPct != null);
    if (s.parts?.length) metrics.append(el('h4','',['bom','assembly','final'].includes(s.stage) ? tr('拆件清单','Part list') : hasPartTopo ? tr('部件 · 拓扑','Parts · Topology') : tr('部件 · 三角面','Parts · Triangles')));
    for (const part of s.parts || []) {
      names.add(part.name);
      const surf = surfaceBadge(part.surfaceType);
      const detail = part.description || (part.faces != null && part.quadPct != null
        ? `${part.faces} ${tr('面','faces')} · ${tr('四边','Quad')} ${part.quadPct}%${part.ngonFaces ? ` · N-gon ${part.ngonFaces}` : ''}`
        : part.triangles);
      metrics.append(el('p','',[part.name,surf,detail].filter(x=>x!=null && x!=='').join(' · ')));
    }
    if (feedback.hidden) {
      for (const issue of metrics.querySelectorAll('.af-issue')) issue.disabled = true;
      return;
    }
    ui.parts.replaceChildren(new Option(tr('全部 / 手动填写','All / enter manually'),''),...[...names].filter(Boolean).map(n => new Option(n,n)));
    if (names.has(ui.part.value)) ui.parts.value = ui.part.value;
    const targets = targetParts(r);
    const previous = reset ? '' : ui.targetPart.value;
    ui.target.hidden = !targets.size || !!r.partId;
    ui.targetPart.replaceChildren(new Option(tr('整机','Whole model'),''),...[...targets].map(([id,name]) => new Option(name,id)));
    if (targets.has(previous)) ui.targetPart.value = previous;
    updateRange(r);
  }
  function updateRange(r) {
    const partStages = r.partId && r.step?.partRefinementStages;
    const stages = partStages || rangeFor(r,rows,ui.targetPart.value);
    const end = explicitEnd && stages.includes(ui.through.value) ? ui.through.value :
      partStages ? stages.at(-1) : stages.findLast(stage => rows.some(v => v.step && v.stage === stage));
    ui.through.replaceChildren(...stages.map(k => new Option(stageName(k),k)));
    ui.through.value = end;
    refreshForm();
  }
  function refreshForm() {
    const r = current();
    if (!r?.step || ui.feedback.hidden) return;
    const locked = !!(data.running || data.busy || pending);
    ui.feedback.disabled = locked;
    ui.lock.hidden = !locked;
    ui.lock.textContent = pending ? tr('正在提交…','Submitting…') : tr('任务进行中，结束后可反馈。','Feedback is available when the task finishes.');
    ui.refine.disabled = locked || !onRefine || !ui.message.value.trim();
    for (const issue of ui.metrics.querySelectorAll('.af-issue')) issue.disabled = locked;
    const route = routeStages().map(stageName);
    ui.route.textContent = `${tr('从','From')} ${r.title} (${r.id}) ${tr('重跑','rerun')} ${route.join(' → ')}` +
      (r.step.partRefinementStages ? tr('。仅修订该部件，整机装配和终审保持原版本。',
        '. This edits one part. The existing assembly and final review stay unchanged.') : '');
  }
  function routeStages() {
    return Array.from(ui.through.options,o => o.value).slice(0,ui.through.selectedIndex+1);
  }
  ui.targetPart.onchange = () => { explicitEnd = false; updateRange(current()); };
  ui.parts.onchange = () => { ui.part.value = ui.parts.value; };
  ui.part.oninput = () => { ui.parts.value = ''; };
  ui.message.oninput = refreshForm;
  ui.through.onchange = () => { explicitEnd = true; refreshForm(); };
  ui.refine.onclick = async () => {
    const row = current(), message = ui.message.value.trim(), throughStage = ui.through.value;
    const stages = routeStages();
    if (!onRefine || !message || pending || data.running || data.busy || !editable(row) || !stages.length) return;
    const {step} = row;
    const request = pending = {checkpointId:step.id,key:data.key,part:ui.part.value.trim(),message,fromStage:step.stage,throughStage,stages};
    const partId = row.partId || ui.targetPart.value;
    if (partId) request.partId = partId;
    ui.notice.textContent = '';
    refreshForm();
    try {
      await onRefine(request);
      if (pending === request && selected === step.id) {
        ui.message.value = '';
        ui.notice.textContent = tr('已提交改进意见','Feedback submitted');
      }
    } catch (error) {
      if (pending === request && selected === step.id) ui.notice.textContent = error?.message || String(error);
    } finally {
      if (pending === request) { pending = null; refreshForm(); }
    }
  };

  function clear(keepSettings = false) {
    stopLiveTick();
    data = identity = signature = selected = bounds = pending = drag = timings = null;
    clockOffsetMs = 0;
    lastRunKey = '';
    choices.clear();
    if (!keepSettings) {
      ui.settingsPanel.hidden = true;
      syncSettings();
    }
    rows = []; pinned = needsFit = manualView = false;
    world.replaceChildren();
    ui.total.hidden = true;
    ui.total.replaceChildren();
    ui.liveBar.replaceChildren();
    ui.liveBar.hidden = true;
    ui.route.textContent = '';
    ui.parts.replaceChildren();
    ui.targetPart.replaceChildren();
    ui.through.replaceChildren();
    showDetails(null,true);
    ui.status.textContent = ui.activity.textContent = ui.round.textContent = ui.empty.textContent = '';
    ui.activity.title = '';
    ui.latest.disabled = ui.exportTop.disabled = ui.progress.hidden = true;
  }
  function update(next) {
    const id = JSON.stringify([next.projectId,next.key]);
    // Settings belong to the project, not to a trace. The first response or
    // a replacement reference can change the trace key while editing.
    if (identity !== id) clear(!data || data.projectId === next.projectId);
    identity = id;
    data = next;
    clockOffsetMs = typeof next.serverNow === 'number' && Number.isFinite(next.serverNow) ? next.serverNow - Date.now() : 0;
    syncSettings();
    const statuses = {idle:tr('Agent 流程','Agent flow'),completed:tr('已完成','Completed'),waiting_user:tr('等待回复','Waiting for input'),
      pausing:tr('正在暂停','Pausing'),recovering:tr('正在恢复','Recovering'),unavailable:tr('状态未知','Status unavailable'),
      max_rounds:tr('已达轮数上限','Round limit'),stalled:tr('已暂停','Paused'),aborted:tr('已停止','Stopped'),
      error:tr('运行失败','Run failed'),single_turn:tr('本轮结束','Turn finished')};
    ui.status.textContent = data.running ? tr('执行中','Running') : statuses[data.status] || tr('执行流程','Agent flow');
    // The ledger total is the union of active intervals across all workers.
    // Refresh its anchor without rebuilding the graph on every poll.
    const metered=Number.isFinite(data.activeMs);
    const start=typeof data.startedAt==='number' ? data.startedAt : Date.parse(data.startedAt);
    const prefix=tr('总用时 ','Total ');
    ui.total.hidden=!metered && !(data.running && Number.isFinite(start));
    ui.total.replaceChildren();
    if (!ui.total.hidden) {
      if (data.running && data.ticking!==false)
        ui.total.append(makeLiveSpan('',prefix,metered ? nowSynced() : start,metered ? data.activeMs : 0));
      else ui.total.textContent=prefix+formatDuration(data.activeMs);
    }
    ui.activity.title = ui.activity.textContent = data.activity || '';
    ui.round.textContent = data.maxRounds ? `${tr('主控轮次','Master')} ${data.round ?? 0}/${data.maxRounds}` : '';
    ui.progress.hidden = !data.maxRounds;
    ui.progress.max = data.maxRounds || 1;
    ui.progress.value = data.round || 0;
    ui.empty.textContent = data.running ? tr('等待首个版本…','Waiting for the first version…') : tr('暂无执行记录','No execution history');
    const nextRunKey = data.runId || data.parallel?.parts?.map(p => p.runId).join(',') || '';
    const editingFeedback = Boolean(ui.message.value.trim() || (!ui.feedback.hidden && ui.feedback.contains(document.activeElement)));
    if (data.running && nextRunKey && nextRunKey !== lastRunKey && !editingFeedback) {
      choices.clear();
      pinned = false;
    }
    if (nextRunKey) lastRunKey = nextRunKey;
    const nextSignature = JSON.stringify([getLocale(),data.steps,data.published,data.selectedId,data.sourceUrl,data.sourceName,data.running,data.ticking,metered,data.runId,data.baseId,data.round,data.startedAt,data.activeNodes,data.parallel]);
    if (nextSignature === signature) {
      const caption=world.querySelector('[data-af="working"] span:last-child');
      if (caption) caption.textContent=data.activity || tr('等待产物','Awaiting build');
      syncLiveTick();
      refreshForm(); return;
    }
    signature = nextSignature;
    ui.fit.textContent = tr('适应画布','Fit');
    ui.latest.textContent = tr('聚焦最新','Latest');
    toggle(details.hidden);
    ui.feedback.querySelector('legend').textContent = tr('从此版本改进','Refine this version');
    ui.targetLabel.textContent = tr('重跑范围','Rerun target');
    ui.partLabel.textContent = tr('问题部件（可选）','Problem part (optional)');
    ui.part.placeholder = tr('手动填写部件名称','Enter a part name');
    ui.part.setAttribute('aria-label',ui.part.placeholder);
    ui.messageLabel.textContent = tr('改进意见','Feedback');
    ui.endLabel.textContent = tr('重跑至','Rerun through');
    ui.refine.textContent = tr('提交并重跑','Submit & rerun');
    const old = selected, previous = bounds, first = !bounds || !rows.length;
    rows = versions(data);
    if (!current()) pinned = false;
    if (!pinned) {
      const active = data.running && (rows.find(r=>r.id===data.parallel?.baseId) ||
        (data.runId && rows.findLast(r => runOf(r) === data.runId)));
      selected = active?.id ?? rows.find(r => r.id === data.selectedId)?.id ?? latest()?.id;
    }
    draw(old !== selected);
    // Keep growing parallel lanes in view until the user pans, zooms or pins a version.
    const split = data.parallel?.parts?.length > 1 || bounds.height > H;
    if (first || (split && !manualView && !pinned && (bounds.width!==previous.width || bounds.height!==previous.height))) fit();
    const target = current();
    if (!split && !pinned && target && viewport.clientWidth && (first || old !== selected) &&
        (scale < .48 || x+(target.x+W)*scale > viewport.clientWidth || y+(target.y+H)*scale > viewport.clientHeight)) {
      scale = Math.min(.9, viewport.clientWidth/(W+70));
      x = viewport.clientWidth/2-(target.x+W/2)*scale;
      y = viewport.clientHeight/2-(target.y+H/2)*scale;
      transform();
    }
  }
  // Editing pins the checkpoint even if the agent selects a newer result during polling.
  ui.feedback.addEventListener('focusin',() => { pinned = true; });
  ui.feedback.oninput = ui.feedback.onchange = () => { pinned = true; };
  onLocaleChange(() => { labelSettings(); if (data) update(data); else syncSettings(); });
  clear();
  return {update,fit,clear,syncSettings};
}
