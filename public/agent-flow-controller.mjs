import {createAgentFlow} from './agent-flow.mjs';
import {tr,onLocaleChange} from './i18n.mjs';
import {unzip,sha256} from './mgem-project.mjs';

// Native canvas inputs are reference evidence, not Agent output. They are
// read-only and never become dependencies or selectable branch sources.
export function referenceInputs(graph,fileUrl) {
  const rows=[];
  for (const n of graph.nodes) {
    if (!['part_design','balance_views','part_views','auto_split'].includes(n.type)) continue;
    const stage=({balance_views:'whole_views',auto_split:'bom'})[n.type] || n.type;
    const design = n.type==='part_views' && graph.nodes.find(p=>p.type==='part_design' && graph.edges.some(e=>e.fromNode===p.id && e.toNode===n.id && e.toPort==='source'));
    const partId = stage.startsWith('part_') ? n.params?.partId || design?.params?.partId || design?.id || n.id : '';
    const source={partId,partName:partId ? n.params?.partName : '',stage,readOnly:true,legacy:true,reference:true,parts:[]};
    if (stage==='bom') {
      if (!n.data?.completedStamp || !n.data.bomParts?.length) continue;
      rows.push({...source,id:`input:${n.id}`,parts:n.data.bomParts.map(p=>({id:p.partId,name:p.partName,description:p.splitHint}))});
      continue;
    }
    if (stage==='part_design') {
      const used=new Set();
      for (const doc of [...(n.data?.revisions || []),n.data?.image]) {
        if (!doc?.path || used.has(doc.sha256)) continue;
        used.add(doc.sha256);
        const url=fileUrl(doc);
        if (url) rows.push({...source,id:`input:${n.id}:${doc.sha256}`,inputImages:[{url,label:doc.label || doc.filename || 'design'}]});
      }
    } else {
      const inputImages=Object.entries(n.data?.views || {}).filter(([,doc])=>doc?.path).map(([label,doc])=>({label,url:fileUrl(doc)})).filter(i=>i.url);
      if (inputImages.length) rows.push({...source,id:`input:${n.id}`,inputImages});
    }
  }
  return rows;
}

function downloadBlob(blob, filename) {
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  document.body.append(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 5000);
}

function responseFilename(res, fallback) {
  const cd = res.headers.get('content-disposition') || '';
  const utf8 = /filename\*\s*=\s*UTF-8''([^;\r\n]+)/i.exec(cd);
  if (utf8?.[1]) {
    try { return decodeURIComponent(utf8[1].trim()); } catch {}
  }
  const plain = /filename\s*=\s*"?([^";\r\n]+)"?/i.exec(cd);
  return plain?.[1]?.trim() || fallback;
}

async function readTrace(projectId) {
  let res;
  try {
    res = await fetch(`/api/agy/trace?projectId=${encodeURIComponent(projectId)}`,{cache:'no-store'});
  } catch {
    return {error:tr('连接失败','Connection failed')};
  }
  const data = await res.json().catch(() => null);
  if (!res.ok) {
    // Error messages can contain local file paths. Only expose short diagnostic codes.
    const code = typeof data?.code === 'string' && /^[A-Z][A-Z0-9_]{0,47}$/.test(data.code) ? ` · ${data.code}` : '';
    return {error:`HTTP ${res.status}${code}`};
  }
  if (!Array.isArray(data?.steps)) return {error:tr('响应格式错误','Invalid response')};
  if (data.projectId !== projectId) return {error:tr('工程不匹配','Project mismatch')};
  return {data};
}

// Trace polling is read-only. Explicit project edits go through the canvas callbacks.
export function attachAgentFlow({root, hooks, fileUrl, preview, onToggle, onSettings, onChooseReference, createGraph=createAgentFlow}) {
  const panel = root.querySelector('#ngAgentFlow');
  const button = root.querySelector('#ngAgentFlowBtn');
  let timer, epoch=0, identity, view, loading=false, queued=false;
  async function exportTrace(request) {
    if (request?.mode === 'published' && request.published) {
      return hooks.exportNodeCandidate?.({
        nodeId: request.published.nodeId,
        candidateId: request.published.candidateId,
        formats: request.formats || ['fbx', 'glb'],
      });
    }
    const projectId = request?.projectId || view?.projectId || hooks.get().project.id;
    const key = request?.key || view?.key;
    if (!projectId || !key) throw Error(tr('当前工作区尚未就绪，请先刷新', 'Workspace not ready; refresh first'));
    const formats = Array.isArray(request?.formats) && request.formats.length ? request.formats : ['fbx', 'glb'];
    const payload = {projectId, key, delivery: 'download', formats};
    if (request?.mode === 'ids' && Array.isArray(request.ids) && request.ids.length) {
      payload.mode = 'ids';
      payload.ids = request.ids;
    } else {
      payload.mode = 'top_n';
      payload.count = Number.isInteger(request?.count) ? request.count : 4;
      payload.dedupeByPart = request?.dedupeByPart !== false;
      payload.includeVetoed = request?.includeVetoed !== false;
    }
    hooks.toast?.(tr(`⏳ 正在导出 ${formats.map(f => f.toUpperCase()).join(' + ')}…`, `⏳ Exporting ${formats.map(f => f.toUpperCase()).join(' + ')}…`), 12000);
    const res = await fetch('/api/agy/trace-export', {
      method: 'POST',
      headers: {'Content-Type': 'application/json'},
      body: JSON.stringify(payload),
    });
    if (!res.ok) {
      const err = await res.json().catch(() => ({}));
      const msg = err.error || `Export failed (${res.status})`;
      hooks.toast?.(msg, 5200);
      throw Error(msg);
    }
    const blob = await res.blob();
    const filename = responseFilename(res, `agent-export.${formats.length === 1 && payload.ids?.length === 1 ? formats[0] : 'zip'}`);
    const exportDir = decodeURIComponent(res.headers.get('x-export-dir') || '');
    const count = Number(res.headers.get('x-export-count') || 1);
    downloadBlob(blob, filename);
    hooks.toast?.(
      exportDir
        ? tr(`✓ 已导出 ${count} 个模型：${filename}（同步保存至 ${exportDir}）`, `✓ Exported ${count} model(s): ${filename} (${exportDir})`)
        : tr(`✓ 已导出 ${filename}`, `✓ Exported ${filename}`),
      5000
    );
    return {filename, exportDir, count};
  }
  const graph = createGraph(panel,{
    onSettings, onChooseReference,
    onExport: exportTrace,
    onPreview({nodeId,candidateId,stage,step,references,history,selectedId}) {
      const defaultShading = stage === 'clay' ? 'clay' : 'textured';
      if (!step && history.length < 2) return preview.open(nodeId,{candidateId,defaultShading,references});
      const projectId = hooks.get().project.id, key = view?.key;
      const candidates = history.map(v => ({id:v.id,stage:v.stage,partId:v.partId,version:v.version,score:v.score,
        views:v.references.length ? v.references : v.items.map(x => ({...x,key:x.label.startsWith('render_') ? x.label.slice(7,-4) : x.label}))}));
      // Fetch only the revision being inspected. Never register it as an adopted model.
      async function load(candidate, signal) {
        const v = history.find(row => row.id === candidate.id);
        const {project,files} = hooks.get();
        if (project.id !== projectId || panel.hidden || view?.key !== key) throw Error(tr('工程已切换','Project changed'));
        if (v.published) {
          const p = v.id === selectedId && nodeId ? {nodeId,candidateId} : v.published;
          const node = project.nodeGraph.nodes.find(n => n.id === p.nodeId);
          const asset = node?.data?.candidates?.find(c => c.id === p.candidateId);
          if (asset && files.has(asset.path)) return {candidate:asset,files};
        }
        const missing = tr('检查点不存在或网格校验失败','Missing checkpoint or invalid mesh');
        if (!v.step?.sha256) throw Error(missing);
        const response = await fetch('/api/agy/trace-model?'+new URLSearchParams({projectId,key,id:v.id}), {signal});
        if (!response.ok) throw Error(missing);
        const meshFiles = new Map(Object.entries(await unzip(await response.arrayBuffer())));
        const resources = [];
        for (const [name,bytes] of meshFiles) if (name !== 'model.fbx') resources.push({filename:name,path:name,sha256:await sha256(bytes)});
        if (panel.hidden || view?.key !== key || hooks.get().project.id !== projectId) throw Error(tr('工程已切换','Project changed'));
        return {candidate:{...candidate,path:'model.fbx',sha256:v.step.sha256,resources},files:meshFiles};
      }
      async function onPreviewExport({candidateId: targetId, formats}) {
        const v = history.find(row => row.id === targetId) || history.find(row => row.id === selectedId);
        if (!v) throw Error(tr('未找到可导出的模型版本', 'Exportable version not found'));
        if (v.step?.sha256) return exportTrace({mode: 'ids', ids: [v.id], formats, projectId, key});
        if (v.published) return exportTrace({mode: 'published', published: v.published, formats});
        throw Error(tr('当前版本没有可导出的 3D 网格', 'No exportable 3D mesh for this version'));
      }
      preview.open(selectedId,{defaultShading,candidateId:selectedId,inspection:{candidates,load,onExport:onPreviewExport}});
    },
    async onRefine(request) {
      if (!view || view.busy || view.running || view.key !== request.key || hooks.get().project.id !== view.projectId) {
        throw Error(tr('任务运行中或工程已切换，请刷新。','Job running or project changed. Refresh first.'));
      }
      const projectId = view.projectId;
      try { await hooks.refineAgent({...request,projectId}); }
      finally { refresh(); }
    },
  });
  function label() {
    button.textContent = panel.hidden ? tr('◇ 执行进度图','◇ Progress flow') : tr('← 返回节点画布','← Back to canvas');
    button.setAttribute('aria-pressed',String(!panel.hidden));
  }
  function buildView(data) {
    const project = hooks.get().project;
    const source = project.nodeGraph.nodes.find(n => n.type === 'source_image' && n.data?.image?.path);
    const published = [];
    for (const n of project.nodeGraph.nodes) {
      if (n.type !== 'model_preview' || !n.data?.agentAsset) continue;
      for (const c of n.data.candidates || []) {
        published.push({id:c.checkpointId,partId:c.partId,partName:c.partName,sha256:c.sha256,candidateId:c.id,nodeId:n.id,version:c.version,
          stage:c.stage,score:c.score,previewUrl:fileUrl(c.previewImage),reviewUrls:(c.reviewImages || []).map(fileUrl)});
      }
    }
    const inputs=referenceInputs(project.nodeGraph,fileUrl);
    const count=Array.isArray(data.warnings) ? data.warnings.length : 0;
    const warning=count && tr(`有 ${count} 条记录校验未通过，已隐藏`,`Hidden ${count} unverified record${count===1 ? '' : 's'}`);
    return {...data,activity:warning ? [warning,data.activity].filter(Boolean).join(' · ') : data.activity,
      steps:[...inputs,...(data.steps || [])],published,sourceName:source?.data.image.filename || project.name,
      sourceUrl:fileUrl(source?.data.image),busy:Boolean(data.busy || hooks.session?.()?.isRequestingViews?.())};
  }
  async function refresh() {
    if (panel.hidden) return;
    clearTimeout(timer);
    const projectId = hooks.get().project.id;
    if (identity !== projectId) { epoch++; graph.clear(); view=null; identity=projectId; }
    else graph.syncSettings(); // A committed upload replaces the graph before the next trace arrives.
    if (loading) { queued=true; return; }
    loading=true;
    const token=epoch;
    try {
      const {data,error} = await readTrace(projectId);
      if (token !== epoch || panel.hidden || hooks.get().project.id !== projectId) return;
      if (data) {
        try {
          const next=buildView(data);
          graph.update(next);
          view=next;
          return;
        } catch { /* Keep the last successfully rendered view. */ }
      }
      const reason=error || tr('绘制失败','Rendering failed');
      const activity=tr(`执行记录更新失败（${reason}），${view ? '显示上次记录，' : ''}正在重试…`,
        `Trace update failed (${reason}). ${view ? 'Showing previous records. ' : ''}Retrying…`);
      // A cached graph is useful offline, but its workers may already have stopped.
      if (view) view={...view,busy:true,running:false,ticking:false,status:'unavailable',
        startedAt:null,activeNodes:[],parallel:null};
      graph.update({...(view || buildView({projectId,busy:true})),activity});
    } finally {
      loading=false;
      if (!panel.hidden) {
        timer=setTimeout(refresh,queued ? 0 : view?.busy ? 1800 : 5500);
        queued=false;
      }
    }
  }
  function show(visible=true) {
    if (visible === !panel.hidden) { if (visible) void refresh(); return; }
    epoch++;
    panel.hidden=!visible;
    root.classList.toggle('show-agent-flow',visible);
    label();
    onToggle(visible);
    if (visible) void refresh();
    else clearTimeout(timer);
  }
  button.onclick=()=>show(panel.hidden);
  onLocaleChange(label);
  label();
  return {show,refresh,fit:graph.fit};
}
