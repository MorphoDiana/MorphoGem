// During an exclusive modeling step, persist only client changes. Writing
// the active .mgem or its master ledger would break the Blender snapshot.
import {sha256} from './mgem-project.mjs';
import {mergeLibrary, pruneLibrary} from './workshop-assets.mjs';
import {collectReferencedGraphPaths, isLive2DNodeType, pruneUnusedGraphDocuments} from './node-graph.mjs';

function transact(id, method, value) {
  return new Promise((resolve,reject)=>{
    const scope = globalThis.morphogemDesktop?.libraryScope;
    const req = indexedDB.open('morphogem-workshop-drafts' + (scope ? '-' + scope : ''),1);
    req.onupgradeneeded = ()=>req.result.createObjectStore('drafts');
    req.onerror = ()=>reject(req.error);
    let blocked = false;
    req.onblocked = ()=>{blocked=true; reject(Error('Workshop draft storage blocked'));};
    req.onsuccess = ()=>{
      const db = req.result;
      try {
        if (blocked) return;
        const tx = db.transaction('drafts',method==='get'?'readonly':'readwrite');
        const store = tx.objectStore('drafts');
        const op = method==='put'?store.put(value,id):store[method](id);
        tx.oncomplete = ()=>resolve(op.result);
        tx.onabort = ()=>reject(tx.error);
      } catch (err) { reject(err); }
      finally { db.close(); }
    };
  });
}
export const getDraft = id=>transact(id,'get');
export const clearDraft = id=>transact(id,'delete');
export function saveDraft(project, files, base) {
  const old = new Map(base?.documents?.map(d=>[d.path,d.sha256]));
  const delta = new Map();
  for (const d of project.documents) if (old.get(d.path)!==d.sha256) delta.set(d.path,files.get(d.path));
  return transact(project.id,'put',{project:structuredClone(project), files:delta, base, at:Date.now()});
}

const eq = (x,y)=>JSON.stringify(x)===JSON.stringify(y);
const link = e=>JSON.stringify([e.fromNode,e.fromPort,e.toNode,e.toPort]);
const incoming = (g,id)=>g.edges.filter(e=>e.toNode===id);
const sameEdges = (a,b)=>eq(a.map(link).sort(),b.map(link).sort());
const conflict = () => { throw Error('Live2D draft conflict'); };

export async function recoverDraft(current, files, {project,base,files:delta}) {
  if (current.id!==project.id || current.id!==base?.id) throw Error('Draft project changed');
  const next = structuredClone(current), nextFiles = new Map(files);
  mergeLibrary(next,base,project);
  const graph = next.nodeGraph;
  const before = new Map(base.nodeGraph.nodes.map(n=>[n.id,n]));
  const wanted = new Map(project.nodeGraph.nodes.map(n=>[n.id,n]));
  const ids = new Set([...before.values(),...wanted.values()].filter(n=>isLive2DNodeType(n.type)).map(n=>n.id));
  const inputs = new Set(project.nodeGraph.edges.filter(e=>ids.has(e.toNode)).map(e=>e.fromNode));
  // A modeling result may have arrived after staging. Never replace that
  // result. Only restore edits to the 2D branch and its newly created sources.
  for (const id of inputs) {
    const n = wanted.get(id);
    if (!before.has(id) && ['source_image','style_ref'].includes(n?.type)) ids.add(id);
  }
  for (const id of ids) {
    const prior = before.get(id), n = wanted.get(id);
    if (eq(n,prior)) continue;
    const idx = graph.nodes.findIndex(v=>v.id===id);
    if (!eq(graph.nodes[idx],prior) && !eq(graph.nodes[idx],n)) conflict();
    if (!n) {
      if (idx!==-1) graph.nodes.splice(idx,1);
    } else if (idx===-1) graph.nodes.push(structuredClone(n));
    else graph.nodes[idx]=structuredClone(n);
  }
  // Replacing or removing an input is a change to the entire incoming set.
  // Preserve unrelated model edges and refuse concurrent rewiring of the same rig.
  const present = new Set(graph.nodes.map(n=>n.id));
  for (const id of ids) {
    const prior = incoming(base.nodeGraph,id), draft = incoming(project.nodeGraph,id);
    const live = incoming(graph,id);
    if (sameEdges(prior,draft) || sameEdges(draft,live)) continue;
    if (!sameEdges(live,prior)) conflict();
    graph.edges = graph.edges.filter(e=>e.toNode!==id);
    graph.edges.push(...structuredClone(draft));
  }
  for (const e of graph.edges) {
    if ((ids.has(e.fromNode) || ids.has(e.toNode)) && (!present.has(e.fromNode) || !present.has(e.toNode))) conflict();
  }
  if (ids.has(graph.activeLive2DRigNodeId) && !present.has(graph.activeLive2DRigNodeId)) delete graph.activeLive2DRigNodeId;
  const used = collectReferencedGraphPaths(graph);
  for (const a of next.workshop?.assets||[]) used.add(a.path);
  pruneLibrary(next,nextFiles);
  const existing = new Map(next.documents.map(d=>[d.path,d.sha256]));
  for (const d of project.documents) {
    if (!used.has(d.path) || existing.get(d.path)===d.sha256) continue;
    const bytes = delta.get(d.path);
    if (existing.has(d.path) || !bytes || await sha256(bytes)!==d.sha256) throw Error('Draft asset conflict');
    next.documents.push(d);
    nextFiles.set(d.path,bytes);
  }
  pruneUnusedGraphDocuments(next,nextFiles);
  return {project:next,files:nextFiles};
}
