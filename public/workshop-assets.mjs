// The workshop library is independent of graph selection and topology.
// Immutable payloads can be shared by a model and a source motion.
import {sha256} from './mgem-project.mjs';
import {tr} from './i18n.mjs';
import {jointNames} from './workshop-joints.mjs';

export const MAX_ASSET_BYTES = 128 * 1024 * 1024;
const roles = ['model','motion'];
const pathFor = hash => 'documents/workshop/' + hash;
function isJointMap(value) {
  if (!value || typeof value!=='object' || Array.isArray(value)) return false;
  const indices=Object.values(value);
  return Object.keys(value).every(key=>jointNames.includes(key)) &&
    indices.every(n=>Number.isSafeInteger(n) && n>=0) && indices.length===new Set(indices).size;
}

export function setJointMap(project,id,mapping) {
  const model=project.workshop?.assets.find(a=>a.id===id && a.role==='model');
  if (!model || !isJointMap(mapping)) throw Error(tr('角色版本或关节标注无效。','Invalid model version or joint assignments.'));
  if (Object.keys(mapping).length) model.jointMap={...mapping};
  else delete model.jointMap;
}
export function library(project) {
  return project.workshop ??= {version:1, assets:[], presets:[]};
}

export function validateLibrary(project) {
  const data = project.workshop;
  if (data === undefined) return;
  const invalid = () => { throw Error('Invalid workshop asset manifest'); };
  if (data?.version !== 1 || !Array.isArray(data.assets) || !Array.isArray(data.presets)) invalid();
  const docs = new Map(project.documents.map(d => [d.path,d.sha256]));
  const ids = new Set();
  for (const a of data.assets) {
    if (!a || !roles.includes(a.role) || typeof a.name !== 'string' || !a.name || a.name.length > 160 ||
        !/^[a-f0-9]{64}$/.test(a.sha256) || a.path !== pathFor(a.sha256) || docs.get(a.path) !== a.sha256 ||
        a.id !== a.role+'-'+a.sha256 || ids.has(a.id)) invalid();
    if (a.jointMap!==undefined && (a.role!=='model' || !isJointMap(a.jointMap))) invalid();
    ids.add(a.id);
  }
  const models=new Set(data.assets.filter(a=>a.role==='model').map(a=>a.id));
  for (const p of data.presets) {
    if (!p || typeof p.name !== 'string' || !p.name || p.name.length > 120 || typeof p.id !== 'string' || ids.has(p.id) ||
        !models.has(p.modelId) || !p.weights || typeof p.weights !== 'object' ||
        Array.isArray(p.weights) || Object.values(p.weights).some(v=>!Number.isFinite(v))) invalid();
    ids.add(p.id);
  }
}

// Resolve no external URLs. Self-contained binary assets stay usable when a
// project is reopened offline on a different machine.
export async function prepareAsset(role, name, bytes) {
  if (!roles.includes(role) || !(bytes instanceof Uint8Array) || bytes.length < 16 || bytes.length > MAX_ASSET_BYTES)
    throw Error(tr('文件为空、损坏或超过 128 MiB。','Empty, damaged or larger than 128 MiB.'));
  const clean = String(name).replace(/[\\/:*?"<>|\x00-\x1f]/g,'_').slice(-160);
  const dec = new TextDecoder();
  if (/\.fbx$/i.test(clean)) {
    const head = dec.decode(bytes.subarray(0,4096));
    if (!head.startsWith('Kaydara FBX Binary') && !head.includes('FBXHeaderExtension'))
      throw Error(tr('无法识别 FBX 文件。','Invalid FBX file.'));
  } else {
    const view = new DataView(bytes.buffer,bytes.byteOffset,bytes.byteLength);
    if (!/\.(glb|vrm)$/i.test(clean) || view.getUint32(0,true) !== 0x46546c67 ||
        view.getUint32(4,true)!==2 || view.getUint32(8,true)!==bytes.length ||
        bytes.length<20 || view.getUint32(16,true)!==0x4e4f534a)
      throw Error(tr('请选择自包含的 GLB / VRM 或 FBX 文件。','Choose a self-contained GLB / VRM or FBX.'));
    const gltf = JSON.parse(dec.decode(bytes.subarray(20,20+view.getUint32(12,true))));
    if ([...gltf.images||[],...gltf.buffers||[]].some(v=>v.uri && !/^data:/i.test(v.uri)))
      throw Error(tr('请先嵌入外部纹理和缓冲区。','Embed external images and buffers before import.'));
    if (role === 'motion' && !gltf.animations?.length)
      throw Error(tr('该文件没有动作片段，请作为角色导入。','No clips in this file. Import it as a character.'));
  }
  const hash = await sha256(bytes);
  return {id:role+'-'+hash, role, name:clean, size:bytes.length, sha256:hash, path:pathFor(hash), createdAt:new Date().toISOString()};
}

export function commitAsset({project,files}, asset, bytes) {
  const {assets} = library(project);
  const match = assets.find(a=>a.id===asset.id);
  if (match) return match;
  if (!project.documents.some(d=>d.path===asset.path)) project.documents.push({path:asset.path,sha256:asset.sha256});
  files.set(asset.path, bytes);
  assets.push(asset);
  return asset;
}

export function removeAsset({project,files}, id) {
  const db = library(project);
  const item = db.assets.find(a=>a.id===id);
  db.assets = db.assets.filter(a=>a.id!==id);
  db.presets = db.presets.filter(p=>p.modelId!==id && p.id!==id);
  if (!item || db.assets.some(a=>a.path===item.path)) return;
  project.documents = project.documents.filter(d=>d.path!==item.path);
  files.delete(item.path);
}

// Three-way set merge. New generated results are always separate versions,
// never a mutation of the user's active model or an old expression preset.
export function mergeLibrary(live, base, disk) {
  if (!live.workshop && !disk.workshop && !base?.workshop) return;
  const output = library(live);
  for (const list of ['assets','presets']) {
    const prior = new Set((base?.workshop?.[list]||[]).map(a=>a.id));
    const theirs = new Map((disk.workshop?.[list]||[]).map(a=>[a.id,a]));
    const kept = output[list].filter(a=>!prior.has(a.id) || theirs.has(a.id));
    // Binary revisions are immutable. A joint assignment belongs to one
    // revision. Retain local edits and adopt remote changes to unedited maps.
    if (list==='assets') {
      const old=new Map((base?.workshop?.assets||[]).map(a=>[a.id,a]));
      for (const a of kept) {
        if (!theirs.has(a.id) || a.role!=='model') continue;
        if (JSON.stringify(a.jointMap)===JSON.stringify(old.get(a.id)?.jointMap)) {
          const incoming=theirs.get(a.id).jointMap;
          if (incoming) a.jointMap={...incoming};
          else delete a.jointMap;
        }
      }
    }
    const have = new Set(kept.map(a=>a.id));
    for (const [id,a] of theirs) if (!prior.has(id) && !have.has(id)) kept.push(structuredClone(a));
    output[list] = kept;
  }
  const models = new Set(output.assets.map(a=>a.id));
  output.presets = output.presets.filter(p=>models.has(p.modelId));
}

export function pruneLibrary(project,files) {
  const paths = new Set((project.workshop?.assets||[]).map(a=>a.path));
  project.documents = project.documents.filter(d=>{
    if (!d.path.startsWith('documents/workshop/') || paths.has(d.path)) return true;
    files.delete(d.path);
    return false;
  });
}
