import {createAgentFlow} from './agent-flow.mjs';
import {tr,onLocaleChange} from './i18n.mjs';

// No graph mutations, undo entries, graph ports or stage dispatch. The only
// write path is the explicit refine button on a completed local checkpoint.
export function attachAgentFlow({root, hooks, fileUrl, preview, onToggle}) {
  const panel = root.querySelector('#ngAgentFlow');
  const button = root.querySelector('#ngAgentFlowBtn');
  let timer, epoch=0, identity, view, loading=false, queued=false;
  const graph = createAgentFlow(panel,{
    onPreview({nodeId,candidateId,stage}) {
      preview.open(nodeId,{candidateId,defaultShading:stage === 'clay' ? 'clay' : 'textured'});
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
        published.push({id:c.checkpointId,sha256:c.sha256,candidateId:c.id,nodeId:n.id,version:c.version,
          stage:c.stage,score:c.score,previewUrl:fileUrl(c.previewImage),reviewUrls:(c.reviewImages || []).map(fileUrl)});
      }
    }
    graph.update({...data,published,sourceName:source?.data.image.filename || project.name,
      sourceUrl:fileUrl(source?.data.image),busy:Boolean(data.busy || hooks.session?.()?.isRequestingViews?.())});
  }
  async function refresh() {
    if (panel.hidden) return;
    clearTimeout(timer);
    if (loading) { queued=true; return; }
    loading=true;
    const projectId = hooks.get().project.id, token=epoch;
    if (identity !== projectId) { graph.clear(); view=null; identity=projectId; }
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
