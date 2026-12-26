import {InterpolateDiscrete, InterpolateLinear} from './vendor/three.module.js';
import {trackParts} from './character-player-data.mjs';
import {tr} from './i18n.mjs';

const MAGIC = 0x46546c67, JSON_CHUNK = 0x4e4f534a, BIN_CHUNK = 0x004e4942;
const invalid = () => Error(tr('不支持此 GLB 数据布局，请单独下载骨骼动作。', 'Unsupported GLB layout. Download just the skeletal motion.'));

function parseModel(bytes) {
  if (bytes.length < 20) throw invalid();
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const end = 20 + view.getUint32(12, true);
  if (view.getUint32(0, true) !== MAGIC || view.getUint32(4, true) !== 2 ||
      view.getUint32(8, true) !== bytes.length || view.getUint32(16, true) !== JSON_CHUNK ||
      end > bytes.length || end % 4) throw invalid();
  const json = JSON.parse(new TextDecoder().decode(bytes.subarray(20, end)));
  if (json.buffers?.length !== 1 || json.buffers[0].uri || end + 8 > bytes.length ||
      view.getUint32(end+4, true) !== BIN_CHUNK || view.getUint32(end, true) !== bytes.length-end-8) throw invalid();
  const bin = bytes.subarray(end + 8);
  if (bin.length % 4 || json.buffers[0].byteLength > bin.length) throw invalid();
  return {json, bin};
}

function skeleton(graph) {
  const nodes = [], roots = [], ids = new Map(), names = new Set();
  graph.root.traverse(node => {
    const rest = graph.transforms.get(node);
    if (!rest) return;
    if (graph.rest.has(node) && (!node.name || names.has(node.name))) {
      throw Error(tr('骨骼动作导出需要唯一且非空的关节名称。', 'Skeletal export requires unique, non-empty joint names.'));
    }
    const id = nodes.length;
    ids.set(node, id);
    if (node.name) names.add(node.name);
    nodes.push({name:node.name || ('group_' + id), ...rest});
    const parentId = ids.get(node.parent);
    if (parentId == null) roots.push(id);
    else (nodes[parentId].children ??= []).push(id);
  });
  const json = {
    asset:{version:'2.0', generator:'MorphoGem'}, scene:0, scenes:[{nodes:roots}],
    nodes, skins:[{joints:graph.bones.map(b=>ids.get(b))}], buffers:[{byteLength:0}],
  };
  return {json, bin:new Uint8Array(), ids};
}

function putChunk(out, offset, type, size) {
  out.setUint32(offset, size, true);
  out.setUint32(offset+4, type, true);
}

// A standalone clip consists solely of the authored transform hierarchy and
// its channels. For an existing GLB, append channels against original node
// indices without re-encoding any material, mesh, skin or previous animation.
export function exportCharacterClip(graph, clip, modelBytes = null) {
  const {json, bin, ids = graph.gltfNodeIds} = modelBytes ? parseModel(modelBytes) : skeleton(graph);
  const blocks = [bin];
  let length = bin.length;
  const bufferViews = json.bufferViews ??= [];
  const accessors = json.accessors ??= [];
  const animations = json.animations ??= [];
  const existing = new Set(animations.map(a=>a.name));
  const base = clip.name?.trim() || 'Motion';
  let name = base;
  for (let i = 2; existing.has(name); i++) name = base + '_' + i;
  const animation = {name, channels:[], samplers:[]};
  const paths = {position:'translation',quaternion:'rotation',scale:'scale'};
  const used = new Set();
  function append(values, type, width, bounds) {
    const floats = values instanceof Float32Array ? values : new Float32Array(values);
    if (!floats.every(Number.isFinite)) throw Error(tr('轨道含有无效数据。', 'Track contains invalid values.'));
    blocks.push(new Uint8Array(floats.buffer, floats.byteOffset, floats.byteLength));
    const bufferView = bufferViews.push({buffer:0, byteOffset:length, byteLength:floats.byteLength}) - 1;
    length += floats.byteLength;
    return accessors.push({bufferView,componentType:5126,count:floats.length/width,type,...bounds}) - 1;
  }
  for (const track of clip.tracks) {
    const {node,propertyName} = trackParts(track,graph);
    if (!Object.hasOwn(paths, propertyName) || !graph.transforms.has(node)) continue;
    const id = ids?.get(node);
    if (!Number.isInteger(id) || !json.nodes[id] || json.nodes[id].matrix) throw invalid();
    const path = paths[propertyName], key = id + '/' + path;
    const cubic = track.createInterpolant.isInterpolantFactoryMethodGLTFCubicSpline;
    const width = path === 'rotation' ? 4 : 3;
    if (used.has(key) || !track.times.length || track.times[0] < 0 ||
        track.values.length !== track.times.length * width * (cubic ? 3 : 1) ||
        !track.times.every((v,i)=>i === 0 || v > track.times[i-1]) ||
        (!cubic && ![InterpolateLinear,InterpolateDiscrete].includes(track.getInterpolation()))) {
      throw Error(tr('无法安全写入关节轨道 ', 'Cannot serialize joint track ') + track.name);
    }
    used.add(key);
    const input = append(track.times,'SCALAR',1,{min:[track.times[0]],max:[track.times.at(-1)]});
    const output = append(track.values,width === 4 ? 'VEC4':'VEC3',width);
    const interpolation = cubic ? 'CUBICSPLINE' : track.getInterpolation() === InterpolateDiscrete ? 'STEP':'LINEAR';
    const sampler = animation.samplers.push({input, output, interpolation}) - 1;
    animation.channels.push({sampler,target:{node:id,path}});
  }
  if (!animation.channels.length) throw Error(tr('片段没有可导出的骨骼轨道。','This clip contains no skeletal tracks.'));
  animations.push(animation);
  json.buffers[0].byteLength = length;
  return serializeGlb(json,blocks,length);
}

// glTF stores default weights on the mesh or per node instance. Never change
// the shared mesh defaults or the animation channels referencing that node.
export function exportExpression(graph, modelBytes) {
  const {json,bin}=parseModel(modelBytes);
  const instances=new Map();
  const error=()=>Error(tr('无法将这些形态键写入同一 GLB 节点，请保存为预设。',
    'Cannot represent these weights on a single GLB node. Save a preset instead.'));
  for (const mesh of graph.meshes) {
    if (!mesh.morphTargetInfluences?.length) continue;
    let node=mesh;
    while (node && !graph.gltfNodeIds.has(node)) node=node.parent;
    const index=graph.gltfNodeIds.get(node);
    const entry=json.nodes?.[index];
    const primitives=json.meshes?.[entry?.mesh]?.primitives;
    const weights=Array.from(mesh.morphTargetInfluences);
    if (!primitives?.length || primitives.some(p=>p.targets?.length!==weights.length) ||
        !weights.every(Number.isFinite)) throw error();
    const existing=instances.get(index);
    if (existing && existing.some((v,i)=>v!==weights[i])) throw error();
    instances.set(index,weights);
    entry.weights=weights;
  }
  if (!instances.size) throw error();
  return serializeGlb(json,[bin],bin.length);
}

function serializeGlb(json,blocks,length) {
  const meta = new TextEncoder().encode(JSON.stringify(json));
  const padded = Math.ceil(meta.byteLength/4)*4;
  const bytes = new Uint8Array(28+padded+length);
  const header = new DataView(bytes.buffer);
  header.setUint32(0,MAGIC,true);
  header.setUint32(4,2,true);
  header.setUint32(8,bytes.length,true);
  putChunk(header,12,JSON_CHUNK,padded);
  bytes.set(meta,20);
  bytes.fill(32,20+meta.length,20+padded);
  putChunk(header,20+padded,BIN_CHUNK,length);
  let offset = 28+padded;
  for (const block of blocks) {
    bytes.set(block,offset);
    offset += block.byteLength;
  }
  return bytes;
}
