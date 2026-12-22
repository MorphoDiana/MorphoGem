import {tr, getLocale, onLocaleChange} from './i18n.mjs';
import {openImageZoom} from './image-zoom.mjs';

const stages = ['clay', 'coloring', 'material'];
const isInspection = s => s && (s.id.startsWith('inspection-') || !s.stage || s.stage === 'inspect');
const stageName = stage => ({inspect:tr('检查','Inspection'), clay:tr('白模','Clay'), coloring:tr('上色','Coloring'), material:tr('材质','Material')})[stage] || stage;
const W = 184, H = 178, DX = W + 68, DY = H + 40;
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
function gallery(items) {
  const grid = el('div','af-gallery');
  items.forEach((item,index) => {
    const button = el('button');
    button.title = item.label;
    button.append(image(item), el('span','',item.label));
    button.onclick = () => openImageZoom(items,index);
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
    return {step, id:step.id, stage:isInspection(step) ? 'inspect' : step.stage, score:step.score, title:`#${index+1}`, items, published:[], children:[]};
  });
  const byId = new Map(rows.map(r => [r.id,r]));
  for (const [index,p] of (data.published || []).entries()) {
    const matches = p.sha256 ? rows.filter(r => r.step?.sha256 === p.sha256 && r.stage === p.stage) : [];
    let row = matches.find(r => r.id === p.id) || (!p.id && matches.length === 1 ? matches[0] : null);
    if (!row) {
      row = {id:`published:${p.nodeId}:${p.candidateId ?? index}`, stage:p.stage, score:p.score,
        title:`V${p.version ?? index+1}`, items:[], published:[], children:[]};
      rows.push(row);
    }
    row.published.push(p);
    for (const [i,url] of [p.previewUrl,...(p.reviewUrls || [])].entries()) {
      if (url && !row.items.some(item => item.url === url)) row.items.push({url,label:i ? `${tr('审查','Review')} ${i}` : tr('版本预览','Preview')});
    }
  }
  for (const r of rows) {
    const parent = byId.get(r.step?.parent);
    if (parent && parent !== r) parent.children.push(r);
    r.thumbnail = r.items.find(x => x.label === 'render_iso.png') || r.items.find(x => x.label === 'render_front.png') || r.items[0];
  }
  return rows;
}

// Give each leaf its own lane, centering forks over their descendants. Input order is not ancestry.
function layout(rows) {
  const source = {x:0,y:0,children:[]};
  const seen = new Set(), children = new Set(rows.flatMap(r => r.children));
  let lane = 0, right = 0;
  function visit(r,parent) {
    if (seen.has(r)) return;
    seen.add(r);
    r.parent = parent;
    r.x = parent.x + DX;
    right = Math.max(right,r.x);
    const first = lane;
    for (const child of r.children) visit(child,r);
    if (first === lane) lane++;
    r.y = DY * (first + lane - 1) / 2;
  }
  for (const r of rows) if (!children.has(r)) visit(r,source);
  for (const r of rows) visit(r,source); // Tolerate cyclic or damaged history.
  source.y = Math.max(0,lane-1)*DY/2;
  return {source,right,height:Math.max(0,lane-1)*DY+H};
}

export function createAgentFlow(container,{onRefine,onPreview} = {}) {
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
      <strong data-af="status"></strong><progress data-af="progress"></progress><span data-af="round"></span>
      <span data-af="activity" aria-live="polite"></span>
      <button type="button" data-af="fit"></button><button type="button" data-af="latest"></button>
      <button type="button" data-af="toggle"></button>
    </div>
    <div class="af-body">
      <div data-af="viewport"><div data-af="world"></div><div data-af="empty"></div></div>
      <aside data-af="details">
        <div data-af="summary"></div>
        <fieldset data-af="feedback">
          <legend></legend><div data-af="lock"></div>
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
  let data, identity, signature, rows = [], selected, pinned, bounds, pending;
  let x = 0, y = 0, scale = 1, drag, needsFit = false, explicitEnd = false;
  const {viewport,world,details} = ui;
  const current = () => rows.find(r => r.id === selected);
  const latest = () => rows.findLast(r => r.step) || rows.at(-1);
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
    const rect = viewport.getBoundingClientRect(), ax = e.clientX-rect.left, ay = e.clientY-rect.top;
    const next = Math.max(.02,Math.min(2.5,scale*Math.exp(-e.deltaY*(e.deltaMode ? .05 : .0015))));
    x = ax-(ax-x)*next/scale;
    y = ay-(ay-y)*next/scale;
    scale = next;
    transform();
  };
  viewport.onpointerdown = e => {
    if (e.button !== 1 && (e.button !== 0 || e.target.closest('button'))) return;
    e.preventDefault();
    viewport.setPointerCapture(e.pointerId);
    drag = {id:e.pointerId,x:x-e.clientX,y:y-e.clientY};
  };
  viewport.onpointermove = e => {
    if (drag?.id !== e.pointerId) return;
    x = drag.x+e.clientX; y = drag.y+e.clientY;
    transform();
  };
  viewport.onlostpointercapture = () => { drag = null; };
  ui.fit.onclick = fit;
  ui.latest.onclick = () => focusVersion(latest());
  function focusVersion(r) {
    if (!r) return;
    select(r);
    if (container.clientWidth <= 650) toggle(true);
    scale = Math.min(1,viewport.clientWidth/(W+32),viewport.clientHeight/(H+32)) || 1;
    x = viewport.clientWidth/2-(r.x+W/2)*scale;
    y = viewport.clientHeight/2-(r.y+H/2)*scale;
    transform();
  }
  function toggle(hidden) {
    details.hidden = hidden;
    ui.toggle.setAttribute('aria-expanded',String(!hidden));
    ui.toggle.textContent = hidden ? tr('展开详情','Show details') : tr('收起详情','Hide details');
  }
  ui.toggle.onclick = () => toggle(!details.hidden);
  function select(r) {
    pinned = true;
    toggle(false);
    if (selected === r.id) return;
    selected = r.id;
    draw(true);
  }
  function draw(reset) {
    const chosen = current();
    const {source,right,height} = layout(rows);
    bounds = {width:right+W+(chosen || data.running ? DX : 0),height};
    const svg = document.createElementNS('http://www.w3.org/2000/svg','svg');
    svg.setAttribute('width',bounds.width);
    svg.setAttribute('height',height);
    world.replaceChildren(svg);
    function edge(a,b,active) {
      const path = document.createElementNS(svg.namespaceURI,'path');
      const sx = a.x+W, sy = a.y+H/2, ey = b.y+H/2;
      path.setAttribute('d',`M${sx} ${sy} C${sx+36} ${sy},${b.x-36} ${ey},${b.x} ${ey}`);
      path.dataset.from = a.id ?? 'input';
      path.dataset.to = b.id ?? 'output';
      if (active) path.classList.add('af-active');
      svg.append(path);
    }
    function card(pos,kind,title,thumb,caption,click) {
      const box = el(click ? 'button' : 'div','af-card');
      box.dataset.af = kind;
      box.style.left = `${pos.x}px`; box.style.top = `${pos.y}px`;
      box.append(el('strong','',title),thumb ? image(thumb) : el('span','af-placeholder','—'),el('span','',caption));
      if (click) box.onclick = click;
      world.append(box);
      return box;
    }
    const input = {url:data.sourceUrl,label:data.sourceName || tr('参考图','Reference')};
    card(source,'input',tr('输入','Input'),input.url && input,input.label,input.url && (() => openImageZoom([input])));
    const branch = new Set();
    for (let r = chosen; r; r = r.parent) branch.add(r);
    for (const r of rows) {
      if (r.step && ((!r.step.parent && !isInspection(r.step)) || r.parent !== source)) edge(r.parent,r,branch.has(r));
      const title = `${r.title} · ${stageName(r.stage)}`;
      const suffix = r.published.length ? tr('已发布','Published') : r.step?.round != null ? `${tr('轮次','Round')} ${r.step.round}` : '';
      const box = card(r,r.step ? 'step' : 'published',title,r.thumbnail,`${tr('评分','Score')} ${r.score ?? '—'}   ${suffix}`,() => select(r));
      box.dataset.id = r.id;
      box.dataset.stage = r.stage;
      box.title = `${title} · ${r.id}`;
      box.setAttribute('aria-pressed',String(r === chosen));
      if (r.id === data.selectedId) box.dataset.agentSelected = 'true';
    }
    if (chosen) {
      // Place the selected result below occupied lanes when a historical checkpoint has descendants.
      const output = {x:chosen.x+DX,y:chosen.y};
      while (rows.some(r => r.x === output.x && Math.abs(r.y-output.y)<DY)) output.y += DY;
      bounds.height = Math.max(height,output.y+H);
      svg.setAttribute('height',bounds.height);
      edge(chosen,output,true);
      card(output,'output',tr('选中产物','Selected output'),chosen.thumbnail,`${chosen.title} · ${stageName(chosen.stage)}`,
        chosen.thumbnail && (() => openImageZoom(chosen.items,chosen.items.indexOf(chosen.thumbnail))));
    }
    if (data.running) {
      const origin = (data.runId && rows.findLast(r => r.step?.run === data.runId && !isInspection(r.step))) ||
        rows.find(r => r.id === data.baseId) || rows.find(r => r.id === data.selectedId) || source;
      const live = {id:'working', x:origin.x+DX, y:origin.y};
      const occupied = Array.from(world.querySelectorAll('.af-card'));
      while (occupied.some(n => parseInt(n.style.left,10) === live.x && Math.abs(parseInt(n.style.top,10)-live.y)<DY)) live.y += DY;
      bounds.height = Math.max(bounds.height, live.y+H);
      svg.setAttribute('height',bounds.height);
      edge(origin,live,true);
      const node = card(live,'working',tr('Agent 执行中','Agent working'),null, data.activity || tr('等待产物','Awaiting build'));
      node.querySelector('.af-placeholder').textContent = data.round ? `${tr('第','Round ')}${data.round}${tr(' 轮','')}` : '…';
    }
    ui.latest.disabled = !rows.length;
    ui.empty.hidden = !!rows.length;
    showDetails(chosen,reset);
  }

  function showDetails(r,reset) {
    const {summary,metrics,feedback} = ui;
    summary.replaceChildren(); metrics.replaceChildren();
    const s = r?.step;
    feedback.hidden = !s || !stages.includes(r.stage);
    feedback.disabled = feedback.hidden;
    if (reset) {
      details.scrollTop = 0;
      ui.message.value = ui.part.value = ui.notice.textContent = '';
      explicitEnd = false;
    }
    if (!r) return;
    summary.append(el('h3','',`${r.title} · ${stageName(r.stage)} · ${tr('评分','Score')} ${r.score ?? '—'}`));
    if (!s) summary.append(el('p','af-warning',tr('仅有发布版本，本地检查点不可用，无法从此继续。','Published version only. No local checkpoint to resume from.')));
    else summary.append(el('p','af-muted',[s.id,s.createdAt,s.action].filter(Boolean).join(' · ')));
    if (isInspection(s)) {
      const parent = rows.find(row => row.step && row.id === s.parent);
      summary.append(el('p','af-warning',parent
        ? tr('检查记录只读。如需改进，请选择关联的父版本。','Read-only inspection. Select its parent version to refine.')
        : tr('检查记录只读，未找到关联的父版本。','Read-only inspection. Parent version unavailable.')));
      if (parent) {
        const button = el('button','',`${tr('选择父版本','Select parent')} ${parent.title} · ${stageName(parent.stage)}`);
        button.dataset.af = 'parent';
        button.onclick = () => focusVersion(parent);
        summary.append(button);
      }
    }
    for (const p of r.published) {
      const button = el('button','',`${tr('预览发布版本','Preview published version')} V${p.version ?? ''}`);
      button.dataset.af = 'preview';
      button.disabled = !onPreview;
      button.onclick = () => onPreview?.({nodeId:p.nodeId,candidateId:p.candidateId,stage:p.stage});
      summary.append(button);
    }
    if (r.items.length) summary.append(gallery(r.items));
    if (!s) return;
    const names = new Set();
    metrics.append(el('h4','',tr('诊断与指标','Diagnostics')),
      el('p','',`${tr('面数','Faces')} ${s.faces ?? '—'} · ${tr('缺失边线','Missing edges')} ${s.missing == null ? '—' : s.missing+'%'}`));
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
    if (s.projection != null) metrics.append(el('h4','',tr('投影','Projection')),el('p','af-muted',JSON.stringify(s.projection)));
    if (s.parts?.length) metrics.append(el('h4','',tr('部件 · 三角面','Parts · Triangles')));
    for (const part of s.parts || []) {
      names.add(part.name);
      metrics.append(el('p','',`${part.name} · ${part.triangles ?? '—'}`));
    }
    if (feedback.hidden) {
      for (const issue of metrics.querySelectorAll('.af-issue')) issue.disabled = true;
      return;
    }
    ui.parts.replaceChildren(new Option(tr('全部 / 手动填写','All / enter manually'),''),...[...names].filter(Boolean).map(n => new Option(n,n)));
    if (names.has(ui.part.value)) ui.parts.value = ui.part.value;
    const start = stages.indexOf(s.stage);
    const end = explicitEnd ? ui.through.value : stages[Math.max(start,...rows.map(v => stages.indexOf(v.stage)))];
    ui.through.replaceChildren(...stages.slice(start).map(k => new Option(stageName(k),k)));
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
    const route = stages.slice(stages.indexOf(r.stage),stages.indexOf(ui.through.value)+1).map(stageName);
    ui.route.textContent = `${tr('从','From')} ${r.title} (${r.id}) ${tr('重跑','rerun')}: ${route.join(' → ')}`;
  }
  ui.parts.onchange = () => { ui.part.value = ui.parts.value; };
  ui.part.oninput = () => { ui.parts.value = ''; };
  ui.message.oninput = refreshForm;
  ui.through.onchange = () => { explicitEnd = true; refreshForm(); };
  ui.refine.onclick = async () => {
    const step = current()?.step, message = ui.message.value.trim(), throughStage = ui.through.value;
    if (!step || isInspection(step) || !onRefine || !message || pending || data.running || data.busy || !stages.includes(step.stage) || stages.indexOf(throughStage)<stages.indexOf(step.stage)) return;
    const request = pending = {checkpointId:step.id,key:data.key,part:ui.part.value.trim(),message,fromStage:step.stage,throughStage};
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

  function clear() {
    data = identity = signature = selected = bounds = pending = drag = null;
    rows = []; pinned = needsFit = false;
    world.replaceChildren();
    ui.route.textContent = '';
    ui.parts.replaceChildren();
    ui.through.replaceChildren();
    showDetails(null,true);
    ui.status.textContent = ui.activity.textContent = ui.round.textContent = ui.empty.textContent = '';
    ui.activity.title = '';
    ui.latest.disabled = ui.progress.hidden = true;
  }
  function update(next) {
    const id = JSON.stringify([next.projectId,next.key]);
    if (identity !== id) clear();
    identity = id;
    data = next;
    const statuses = {idle:tr('Agent 流程','Agent flow'),completed:tr('已完成','Completed'),waiting_user:tr('等待回复','Waiting for input'),
      max_rounds:tr('已达轮数上限','Round limit'),stalled:tr('已暂停','Paused'),aborted:tr('已停止','Stopped'),
      error:tr('运行失败','Run failed'),single_turn:tr('本轮结束','Turn finished')};
    ui.status.textContent = data.running ? tr('执行中','Running') : statuses[data.status] || tr('执行流程','Agent flow');
    ui.activity.title = ui.activity.textContent = data.activity || '';
    ui.round.textContent = data.maxRounds ? `${tr('轮次','Round')} ${data.round ?? 0}/${data.maxRounds}` : '';
    ui.progress.hidden = !data.maxRounds;
    ui.progress.max = data.maxRounds || 1;
    ui.progress.value = data.round || 0;
    ui.empty.textContent = data.running ? tr('等待首个版本…','Waiting for the first version…') : tr('暂无执行记录','No execution history');
    const nextSignature = JSON.stringify([getLocale(),data.steps,data.published,data.selectedId,data.sourceUrl,data.sourceName,data.running,data.runId,data.baseId,data.round]);
    if (nextSignature === signature) {
      const caption=world.querySelector('[data-af="working"] span:last-child');
      if (caption) caption.textContent=data.activity || tr('等待产物','Awaiting build');
      refreshForm(); return;
    }
    signature = nextSignature;
    ui.fit.textContent = tr('适应画布','Fit');
    ui.latest.textContent = tr('聚焦最新','Latest');
    toggle(details.hidden);
    ui.feedback.querySelector('legend').textContent = tr('从此版本改进','Refine this version');
    ui.partLabel.textContent = tr('问题部件（可选）','Problem part (optional)');
    ui.part.placeholder = tr('手动填写部件名称','Enter a part name');
    ui.part.setAttribute('aria-label',ui.part.placeholder);
    ui.messageLabel.textContent = tr('改进意见','Feedback');
    ui.endLabel.textContent = tr('重跑至','Rerun through');
    ui.refine.textContent = tr('提交并重跑','Submit & rerun');
    const old = selected, first = !bounds || !rows.length;
    rows = versions(data);
    if (!current()) pinned = false;
    if (!pinned) {
      const active = data.running && data.runId ? rows.findLast(r => r.step?.run === data.runId) : null;
      selected = active?.id ?? rows.find(r => r.id === data.selectedId)?.id ?? latest()?.id;
    }
    draw(old !== selected);
    if (first) fit();
    const target = current();
    if (!pinned && target && viewport.clientWidth && (first || old !== selected) &&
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
  onLocaleChange(() => { if (data) update(data); });
  clear();
  return {update,fit,clear};
}
