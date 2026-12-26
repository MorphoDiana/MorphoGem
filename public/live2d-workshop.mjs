import {tr} from './i18n.mjs';
import {packProject} from './mgem-project.mjs';
import {
  collectReferencedGraphPaths, connectedLive2DRigNode, getNode, isLive2DNodeType,
  nodeInputStamp, registerGraphDocument, selectAgyStageExecution,
} from './node-graph.mjs';

const stale = () => Error(tr('2.5D 角色或输入已变更，请检查后重试。', 'The 2.5D character or inputs changed. Review and retry.'));

// Capture the selected branch, never the rest of the project or its current viewport.
// The snapshot is also a version check: a new 3D candidate must not invalidate a rig.
function branch(project, id, {dispatch = false} = {}) {
  const graph = project.nodeGraph;
  const links = connectedLive2DRigNode(graph, id);
  if (!links?.rigNode && !links?.layersNode) throw stale();
  const nodes = [links.sourceNode, links.styleNode, links.layersNode, links.rigNode, links.exportNode].filter(Boolean);
  const ids = new Set(nodes.map(n => n.id));
  const edges = graph.edges.filter(e => ids.has(e.toNode) && ids.has(e.fromNode));
  const version = JSON.stringify([project.id, nodes.map(node => {
    const {runtimeStatus, ...data} = node.data || {};
    // Auditing or exporting an existing rig while waiting does not change
    // the requested artwork, layers or bindings. Keep the write check stricter.
    if (dispatch && isLive2DNodeType(node.type)) {
      delete data.audit;
      delete data.manifestDoc;
      delete data.exportRecord;
    }
    return [node.id, node.type, node.params, data];
  }), edges.map(e => [e.fromNode, e.fromPort, e.toNode, e.toPort]).sort()]);
  return {links, nodes, edges, version};
}

export function captureLive2D(get, targetId, isSwitching = () => false) {
  const {project, files} = get();
  if (isSwitching()) throw stale();
  const {version, nodes, edges} = branch(project, targetId);
  const check = () => {
    const live = get();
    if (isSwitching() || live.project.id !== project.id) throw stale();
    const latest = branch(live.project, targetId);
    if (latest.version !== version) throw stale();
    return {...live, ...latest.links};
  };
  // Build the zip immediately from just the referenced character files. The audit
  // uses a distinct scratch project ID even against hosts with legacy write-back.
  const pack = ({scratch = false} = {}) => {
    check();
    const nodeGraph = {version: 1, nodes, edges};
    const used = collectReferencedGraphPaths(nodeGraph);
    return packProject({
      id: scratch ? crypto.randomUUID() : project.id, name: project.name, targetHeight: project.targetHeight,
      nodeGraph, documents: project.documents.filter(doc => used.has(doc.path)),
    }, files);
  };
  return {check, pack};
}

export function createLive2DOperations({get, changed, download, toast, isSwitching, request = fetch}) {
  async function post(action, targetId, snapshot) {
    const {bytes} = await snapshot.pack({scratch: action === 'audit'});
    snapshot.check();
    const res = await request('/api/node-graph/live2d/' + action, {
      method: 'POST',
      headers: {'Content-Type': 'application/octet-stream', 'X-Node-Id': targetId, 'X-Live2D-Snapshot': '1'},
      body: bytes,
    });
    if (!res.ok) {
      const error = await res.json().catch(() => ({}));
      throw Error(error.error || `Live2D ${action} (${res.status})`);
    }
    return res;
  }

  async function auditLive2DRig(id = '') {
    const target = connectedLive2DRigNode(get().project.nodeGraph, id || null)?.rigNode?.id;
    if (!target) throw Error(tr('请先创建 2.5D 绑骨节点。', 'Create a 2.5D rig node first.'));
    const snapshot = captureLive2D(get, target, isSwitching);
    toast(tr('正在审计 Live2D 角色…', 'Auditing Live2D character…'), 6000);
    const res = await post('audit', target, snapshot);
    const data = await res.json();
    if (!data.ok || (data.rigNodeId && data.rigNodeId !== target)) throw Error(data.error || 'Invalid Live2D audit result');
    const staged = {documents: []};
    const files = new Map();
    const manifest = data.manifest && await registerGraphDocument(staged, files, 'manifest.json',
      new TextEncoder().encode(JSON.stringify(data.manifest, null, 2)), `live2d-manifest-${target}`);
    const live = snapshot.check();
    live.rigNode.data ??= {};
    live.rigNode.data.audit = data.audit || null;
    if (manifest) {
      live.project.documents.push(...staged.documents);
      live.files.set(manifest.path, files.get(manifest.path));
      live.rigNode.data.manifestDoc = manifest;
    }
    changed();
    const score = data.audit?.score ?? '--';
    toast(tr(`2.5D 绑定审计完成，${score}/100 分`, `2.5D rig audit finished · ${score}/100`), 4800);
    return data;
  }

  async function exportLive2DAssets(id = '') {
    const links = connectedLive2DRigNode(get().project.nodeGraph, id || null);
    const target = id || links?.exportNode?.id || links?.rigNode?.id;
    if (!target) throw Error(tr('请先创建 2.5D 绑骨节点。', 'Create a 2.5D rig node first.'));
    const snapshot = captureLive2D(get, target, isSwitching);
    toast(tr('正在打包 Cubism 分层 PSD 与皮套…', 'Packaging the Cubism PSD and rig…'), 10000);
    const res = await post('export-psd', target, snapshot);
    const blob = await res.blob();
    const {project, exportNode, rigNode} = snapshot.check();
    const safeName = (project.name || 'character').replace(/[\\/:*?"<>|\x00-\x1f]+/g, '_').trim() || 'character';
    download(blob, `${safeName}-live2d-cubism.zip`);
    if (exportNode) {
      exportNode.data ??= {};
      exportNode.data.exportRecord = {
        sourceStamp: nodeInputStamp(project.nodeGraph, exportNode.id), exportedAt: new Date().toISOString(),
        psdFilename: `${safeName}-cubism.psd`, auditScore: rigNode?.data?.audit?.score ?? null,
      };
      changed();
    }
    toast(tr('已导出 Cubism 分层 PSD 与皮套。', 'Exported Cubism layered PSD and rig.'), 5200);
  }
  return {auditLive2DRig, exportLive2DAssets};
}

// Request exactly the same layer/rig pairs the host will lock. An empty selection
// must never reach the general "views" fallback, which can start other branches.
function captureDispatch(project, ids) {
  const graph = project.nodeGraph;
  if (!ids.length || !ids.every(id => ['live2d_layers', 'live2d_rig'].includes(getNode(graph, id)?.type))) throw stale();
  const {targets} = selectAgyStageExecution(graph, ids, 'views');
  if (!targets.length || !targets.every(n => isLive2DNodeType(n.type))) throw stale();
  const targetNodeIds = targets.map(n => n.id).sort();
  const names = new Set();
  const versions = targetNodeIds.map(id => {
    const {links, version} = branch(project, id, {dispatch: true});
    const {sourceNode, layersNode} = links;
    if (!sourceNode?.data?.image?.sha256 && !layersNode?.data?.masterImage?.sha256 && !layersNode?.data?.layers?.length) {
      throw Error(tr('请先上传角色原画。', 'Upload character artwork first.'));
    }
    names.add(layersNode?.params?.characterId || project.name);
    return version;
  });
  return {targetNodeIds, label: [...names].join(', '), version: JSON.stringify([targetNodeIds, versions])};
}

// Dispatch is explicit, in-memory and at most once. Never replay a potentially
// chargeable AI request after a reload, a rejected submission or a project change.
export function createLive2DQueue({getProject, canDispatch, dispatch, notify, onChange}) {
  const jobs = [];
  const list = () => jobs.filter(j => j.projectId === getProject().id)
    .map(({version, ...entry}) => ({...entry, targetNodeIds: [...entry.targetNodeIds]}));
  const emit = () => onChange(list());
  const remove = job => {
    jobs.splice(jobs.indexOf(job), 1);
    emit();
  };
  function cancel(id) {
    const job = jobs.find(j => j.projectId === getProject().id && j.id === id && j.status === 'queued');
    if (!job) return false;
    remove(job);
    return true;
  }
  function enqueue(ids) {
    const project = getProject();
    const spec = captureDispatch(project, ids);
    if (jobs.some(job => job.projectId === project.id && job.targetNodeIds.some(id => spec.targetNodeIds.includes(id)))) {
      throw Error(tr('此角色已有 2.5D 任务。', 'This character already has a 2.5D job.'));
    }
    const job = {...spec, id: crypto.randomUUID(), projectId: project.id, status: 'queued', createdAt: new Date().toISOString()};
    jobs.push(job);
    emit();
    return job.id;
  }
  function discardOtherProjects() {
    const projectId = getProject().id;
    const old = jobs.filter(job => job.projectId !== projectId && job.status === 'queued');
    if (!old.length) return;
    for (const job of old) jobs.splice(jobs.indexOf(job), 1);
    emit();
    notify(tr('工程已切换，已取消原工程的 2.5D 排队任务。', 'Project changed. Pending 2.5D jobs were cancelled.'));
  }
  async function tick() {
    discardOtherProjects();
    const job = jobs[0];
    if (!job || job.status !== 'queued' || !canDispatch()) return;
    try {
      const project = getProject();
      if (project.id !== job.projectId) throw stale();
      if (captureDispatch(project, job.targetNodeIds).version !== job.version) throw stale();
      job.status = 'dispatching';
      emit();
      await dispatch([...job.targetNodeIds]);
    } catch (err) {
      notify(err.message || String(err));
    } finally {
      remove(job);
    }
  }
  return {list, cancel, enqueue, tick, discardOtherProjects};
}
