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

// Trace polling is read-only. Explicit project edits go through the canvas callbacks.
export function attachAgentFlow({root, hooks, fileUrl, preview, onToggle, onSettings, onChooseReference}) {
  const panel = root.querySelector('#ngAgentFlow');
  const button = root.querySelector('#ngAgentFlowBtn');
  let timer, epoch=0, identity, view, loading=false, queued=false;
  const graph = createAgentFlow(panel,{
    onSettings, onChooseReference,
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
      preview.open(selectedId,{defaultShading,candidateId:selectedId,inspection:{candidates,load}});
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
    button.textContent = panel.hidden ? tr('◇ Agent 流程','◇ Agent flow') : tr('← 返回节点图','← Back to graph');
    button.setAttribute('aria-pressed',String(!panel.hidden));
  }
  function publish(data) {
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
    graph.update({...data,steps:[...inputs,...(data.steps || [])],published,sourceName:source?.data.image.filename || project.name,
      sourceUrl:fileUrl(source?.data.image),busy:Boolean(data.busy || hooks.session?.()?.isRequestingViews?.())});
  }
  async function refresh() {
    if (panel.hidden) return;
    clearTimeout(timer);
    const projectId = hooks.get().project.id, token=epoch;
    if (identity !== projectId) { graph.clear(); view=null; identity=projectId; }
    else graph.syncSettings(); // A committed upload replaces the graph before the next trace arrives.
    if (loading) { queued=true; return; }
    loading=true;
    const current=()=>token === epoch && !panel.hidden && hooks.get().project.id === projectId;
    try {
      const res = await fetch(`/api/agy/trace?projectId=${encodeURIComponent(projectId)}`,{cache:'no-store'});
      const data = await res.json();
      if (!current()) return;
      if (!res.ok || data.projectId !== projectId) throw Error(data.error || 'Trace unavailable');
      view=data;
      publish(data);
    } catch (e) {
      if (!current()) return;
      publish({...view,projectId,busy:true,activity:tr('暂时无法读取执行记录，正在重试…','Trace unavailable; retrying…')});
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
