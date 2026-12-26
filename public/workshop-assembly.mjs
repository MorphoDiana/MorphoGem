import {getLocale, tr} from './i18n.mjs';
import {createNewProject, packProject} from './mgem-project.mjs';
import {connectedAssemblyMeshes, createNode, connectPorts} from './node-graph.mjs';
import {unzipSync} from './vendor/fflate.module.js';
import {MAX_ASSET_BYTES} from './workshop-assets.mjs';

const oversize = () => Error(tr('合并模型超过 128 MiB，请先减面或降低贴图分辨率。',
  'The merged model exceeds 128 MiB. Reduce its mesh or texture resolution.'));
function model(name, bytes, expectRig=false) {
  if (bytes.byteLength>MAX_ASSET_BYTES) throw oversize();
  const view = new DataView(bytes.buffer,bytes.byteOffset,bytes.byteLength);
  if (bytes.byteLength<20 || view.getUint32(0,true)!==0x46546c67 || view.getUint32(4,true)!==2 ||
      view.getUint32(8,true)!==bytes.byteLength || view.getUint32(16,true)!==0x4e4f534a) {
    throw Error(tr('结果不是有效的 GLB 2.0 模型。','The result is not a valid GLB 2.0 model.'));
  }
  const gltf = JSON.parse(new TextDecoder().decode(bytes.subarray(20,20+view.getUint32(12,true))));
  if (!gltf.meshes?.length || (expectRig && !gltf.skins?.length) ||
    [...(gltf.buffers || []),...(gltf.images || [])].some(entry=>entry.uri && !/^data:/i.test(entry.uri))) {
    throw Error(tr('结果缺少网格、蒙皮或内嵌资源。','Missing mesh, skin, or embedded resources.'));
  }
  return {name,bytes};
}

// Select the GLB before inflation. The much larger FBX and .blend are not needed.
export async function extractRigFromZip(zipBlob) {
  const raw = zipBlob instanceof Uint8Array ? zipBlob :
    new Uint8Array(zipBlob instanceof ArrayBuffer ? zipBlob : await zipBlob.arrayBuffer());
  let name;
  const entries = unzipSync(raw, {filter:file=>{
    if (!/^[^/\\\x00-\x1f]+\.glb$/i.test(file.name)) return false;
    if (name) throw Error(tr('导出包中有多个 GLB 文件。','Multiple GLB files in the archive.'));
    if (file.originalSize>MAX_ASSET_BYTES) throw oversize();
    name = file.name;
    return true;
  }});
  if (!name || !entries[name]) throw Error(tr('导出包中没有 GLB 文件。','No GLB file in the archive.'));
  return model(name,entries[name],true);
}

// Flatten chosen static meshes so an Agent preview and a regular model use the
// same assembler. Omit old revisions, role libraries, prompts and reference art.
export async function assembleForWorkshop({project,files}, assemblyNodeId='') {
  const g = project.nodeGraph;
  const choices = (g?.nodes || []).filter(n=>n.type==='assembly_export' &&
    (!assemblyNodeId || n.id===assemblyNodeId) && connectedAssemblyMeshes(g,n.id).length);
  if (!choices.length) throw Error(tr('请先将已生成的部件接入「合并模型」。',
    'Connect the generated parts to an Assembly node first.'));
  if (choices.length!==1) throw Error(tr('请指定要绑定的合并模型。','Choose an assembly to rig.'));
  const source = choices[0];
  const snapshot = createNewProject({name:project.name});
  snapshot.id = project.id;
  snapshot.targetHeight = project.targetHeight;
  const assembly = createNode('assembly_export');
  assembly.params.materialMode = source.params?.materialMode || 'pbr';
  const graph = snapshot.nodeGraph = {version:1,nodes:[assembly],edges:[]};
  const paths = new Set();
  for (const {candidate,meshNodeId,partLabel} of connectedAssemblyMeshes(g,source.id)) {
    const node = createNode('blender_model');
    node.params.title = partLabel;
    node.data = {candidates:[candidate],selectedId:candidate.id};
    graph.nodes.push(node);
    connectPorts(graph,node.id,'mesh',assembly.id,'meshes');
    if (project.placements?.[meshNodeId]) snapshot.placements[node.id] = project.placements[meshNodeId];
    for (const entry of [candidate,...(candidate.resources || [])]) paths.add(entry.path);
  }
  snapshot.documents = project.documents.filter(d=>paths.has(d.path));
  const {bytes} = await packProject(snapshot,files);
  const params = new URLSearchParams({projectId:snapshot.id,assemblyNodeId:assembly.id,locale:getLocale()});
  const response = await fetch('/api/workshop/jobs/assemble?'+params,{
    method:'POST',headers:{'Content-Type':'application/octet-stream'},body:bytes,
  });
  if (!response.ok) {
    const data = await response.json().catch(()=>({}));
    throw Error(data.error || tr('合并模型失败。','Could not assemble the model.'));
  }
  const name = snapshot.name.replace(/[\\/:*?"<>|\x00-\x1f]/g,'_').trim().slice(0,120) || 'character';
  return model(name+'.glb',new Uint8Array(await response.arrayBuffer()));
}
