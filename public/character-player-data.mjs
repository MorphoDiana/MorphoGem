// Three math and asset inspection, also used without WebGL in the player tests.
import {AnimationClip, Box3, Matrix4, PropertyBinding, Quaternion, Vector3} from './vendor/three.module.js';
import {tr} from './i18n.mjs';
import {jointNames} from './workshop-joints.mjs';

const jointAliases = {
  pelvis: 'hips', hip: 'hips', spine01: 'spine', spine1: 'chest', spine02: 'chest',
  spine2: 'upperchest', spine03: 'upperchest', neck01: 'neck',
};
const limbAliases = {
  collar: 'shoulder', clavicle: 'shoulder', arm: 'upperarm', forearm: 'lowerarm',
  elbow: 'lowerarm', wrist: 'hand', upleg: 'upperleg', thigh: 'upperleg',
  leg: 'lowerleg', calf: 'lowerleg', shin: 'lowerleg', knee: 'lowerleg',
  ankle: 'foot', toe: 'toes', toebase: 'toes', ball: 'toes',
};
const fold = name => name.toLowerCase().replace(/[\s_.:\-]/g, '');

// Prefer exact names on custom rigs. Only recognized limb terms can consume a
// single L/R prefix or suffix (so names like "rotor" are left intact).
export function jointKey(name) {
  const key = fold(name).replace(/^(?:mixamorig\d*|bip0*1|jbip|def)/, '');
  const core = key.replace(/^c(?=hips|spine|chest|upperchest|neck|head)/, '');
  if (Object.hasOwn(jointAliases, core)) return jointAliases[core];
  for (const side of ['left', 'right', 'l', 'r']) {
    const limb = key.startsWith(side) ? key.slice(side.length) : key.endsWith(side) ? key.slice(0, -side.length) : '';
    if (Object.hasOwn(limbAliases, limb) || /^(shoulder|(upper|lower)(arm|leg)|hand|foot|toes)$/.test(limb)) {
      return (side[0] === 'l' ? 'left' : 'right') + (limbAliases[limb] || limb);
    }
  }
  return core;
}

function uniqueIndex(items, keyOf) {
  const map = new Map();
  for (const item of items) {
    const key = keyOf(item);
    if (key) map.set(key, map.has(key) ? null : item);
  }
  return map;
}

export function trackParts(track, graph) {
  const {nodeName, objectName, objectIndex, propertyName} = PropertyBinding.parseTrackName(track.name);
  const id = objectName === 'bones' ? objectIndex : nodeName;
  const node = !id || id === '.' ? graph.root : graph.byId.get(id) || graph.byName.get(id);
  return {node, propertyName};
}

export function describeAsset(root, clips, humanBones = new Map(), jointMap = null) {
  root.updateMatrixWorld(true);
  const nodes = [], meshes = [], morphs = [];
  root.traverse(node => {
    nodes.push(node);
    if (!node.isMesh) return;
    const ordinal = meshes.length;
    meshes.push(node);
    const names = new Map(Object.entries(node.morphTargetDictionary || {}).map(([name, i]) => [i, name]));
    node.morphTargetInfluences?.forEach((value, i) => {
      const name = names.get(i) || '#' + (i + 1);
      // A face and its teeth can have separate shapes with identical names.
      morphs.push({mesh: node, ordinal, index: i, key: ordinal + '/' + i + '/' + name, name, initial: value});
    });
  });
  const graph = {
    root, clips, meshes, morphs,
    byId: new Map(nodes.map(n => [n.uuid, n])),
    byName: uniqueIndex(nodes, n => n.name),
  };
  const joints = new Set(nodes.filter(n => n.isBone || humanBones.has(n)));
  // Motion-only glTF files can have joint nodes with no mesh/skin. GLTFLoader
  // represents them as Object3D. Retain their ancestors and unanimated tips.
  if (!joints.size && !meshes.length) {
    for (const clip of clips) for (const track of clip.tracks) {
      const {node} = trackParts(track, graph);
      if (!node || node.isCamera || node.isLight) continue;
      for (let p = node; p && p !== root; p = p.parent) joints.add(p);
      for (const child of node.children) if (!child.isCamera && !child.isLight) joints.add(child);
    }
    if (joints.size) for (const node of nodes) {
      if (node !== root && !node.isCamera && !node.isLight) joints.add(node);
    }
  }
  const bones = nodes.filter(node => joints.has(node));
  const bounds = new Box3();
  const rest = new Map();
  for (const bone of bones) {
    const parent = bone.parent;
    const worldPosition = bone.getWorldPosition(new Vector3());
    bounds.expandByPoint(worldPosition);
    let ancestor = parent;
    while (ancestor && !joints.has(ancestor)) ancestor = ancestor.parent;
    rest.set(bone, {
      key: jointKey(humanBones.get(bone) || bone.name),
      ancestor, depth: ancestor ? rest.get(ancestor).depth + 1 : 0,
      rotation: bone.quaternion.clone(), position: bone.position.clone(), worldPosition,
      world: bone.getWorldQuaternion(new Quaternion()),
      parentWorld: parent?.getWorldQuaternion(new Quaternion()) || new Quaternion(),
      parentMatrix: parent?.matrixWorld.clone() || new Matrix4(),
    });
  }
  const transforms = new Map();
  for (const bone of bones) {
    // Include armature objects and other non-joint ancestors. The user may
    // export while the mixer has a non-neutral frame on screen.
    for (let n = bone; n && !transforms.has(n); n = n.parent) {
      transforms.set(n, {
        translation: n.position.toArray(),
        rotation: n.quaternion.toArray(),
        scale: n.scale.toArray(),
      });
      if (n === root) break;
    }
  }
  Object.assign(graph, {bones, rest, bounds, transforms});
  setJointMap(graph, jointMap);
  return graph;
}

// Stable indices refer to the depth-first bone list, including anonymous
// joints. Never rename source nodes or rewrite clips to persist an assignment.
export function setJointMap(graph, mapping) {
  const invalid = () => Error(tr('骨位映射无效，请检查关节编号和重复指派。', 'Invalid joint map. Check joint indices and duplicate assignments.'));
  if (mapping != null && (typeof mapping !== 'object' || Array.isArray(mapping))) throw invalid();
  const assigned = new Map();
  for (const [slot, index] of Object.entries(mapping || {})) {
    const bone = graph.bones[index];
    if (!jointNames.includes(slot) || !Number.isInteger(index) || !bone || assigned.has(bone)) throw invalid();
    assigned.set(bone, slot);
  }
  const slots = uniqueIndex(graph.bones.filter(b => !assigned.has(b)), b => graph.rest.get(b).key);
  for (const [bone, slot] of assigned) slots.set(jointKey(slot), bone);
  graph.jointMap = {...mapping};
  graph.assigned = assigned;
  graph.slots = slots;
  graph.rootBone = slots.get('hips') || slots.get('root') || graph.bones[0];
}

export function withJointSlot(graph, index, slot) {
  if (!Number.isInteger(index) || !graph.bones[index] || (slot && !jointNames.includes(slot))) {
    throw Error(tr('该骨位不存在。', 'Unknown joint or slot.'));
  }
  const mapping = {...graph.jointMap};
  const previous = graph.assigned.get(graph.bones[index]);
  if (previous) delete mapping[previous];
  if (slot) {
    if (Object.hasOwn(mapping, slot)) throw Error(tr('请先解除已有的骨位指派。', 'Release the existing assignment first.'));
    mapping[slot] = index;
  }
  return mapping;
}

function mapBones(source, target) {
  const pairs = new Map(), used = new Set();
  // Explicit anatomical slots on either rig take precedence over even an
  // exact name match. A missing explicit counterpart must not silently fall
  // back to a conflicting name on the other side.
  for (const slot of new Set([...Object.keys(source.jointMap), ...Object.keys(target.jointMap)])) {
    const key = jointKey(slot);
    const from = source.slots.get(key), to = target.slots.get(key);
    if (from && to) {
      pairs.set(from, to);
      used.add(to);
    }
  }
  for (const keyOf of [b => b.name, b => fold(b.name), (b, g) => g.rest.get(b).key]) {
    const src = uniqueIndex(source.bones.filter(b => !source.assigned.has(b)), b => keyOf(b, source));
    const dest = uniqueIndex(target.bones.filter(b => !target.assigned.has(b)), b => keyOf(b, target));
    for (const [key, from] of src) {
      const to = dest.get(key);
      if (!from || !to || pairs.has(from) || used.has(to)) continue;
      pairs.set(from, to);
      used.add(to);
    }
  }
  return pairs;
}

// The local forward axis may be baked into vertices/joint positions or carried
// by an armature transform. Measure the anatomical lateral axis in world space
// at bind time. Do not infer an orientation for ambiguous or non-humanoid rigs.
function restLateral(graph) {
  const slots = graph.slots;
  for (const pair of ['upperleg', 'upperarm', 'shoulder']) {
    const left = graph.rest.get(slots.get('left' + pair));
    const right = graph.rest.get(slots.get('right' + pair));
    if (!left || !right) continue;
    const lateral = left.worldPosition.clone().sub(right.worldPosition).setY(0);
    if (lateral.lengthSq() > 1e-12) return lateral.normalize();
  }
  return null;
}

function facingOffset(source, target) {
  const a = restLateral(source), b = restLateral(target);
  if (!a || !b) return new Quaternion();
  // Use an explicit yaw axis, including when the two vectors are antiparallel.
  const yaw = Math.atan2(a.z * b.x - a.x * b.z, a.dot(b));
  return new Quaternion().setFromAxisAngle(new Vector3(0, 1, 0), yaw);
}

// Transport local rotations in the two rigs' rest frames. This keeps bind
// rotations, bone lengths and non-animated helper joints on the destination.
function convertRotations(track, from, to, facing) {
  const left = to.parentWorld.clone().invert().multiply(facing).multiply(from.parentWorld);
  const right = from.world.clone().invert().multiply(facing.clone().invert()).multiply(to.world);
  const q = new Quaternion();
  for (let i = 0; i < track.values.length; i += 4) {
    // The same linear quaternion transform also applies to cubic tangents.
    q.fromArray(track.values, i).premultiply(left).multiply(right).toArray(track.values, i);
  }
}

function convertPositions(track, from, to, ratio, facing) {
  const cubic = track.createInterpolant.isInterpolantFactoryMethodGLTFCubicSpline;
  const transform = to.parentMatrix.clone().invert().multiply(new Matrix4().makeRotationFromQuaternion(facing))
    .multiply(from.parentMatrix).setPosition(0, 0, 0);
  const p = new Vector3();
  for (let i = 0; i < track.values.length; i += 3) {
    const tangent = cubic && i % 9 !== 3;
    p.fromArray(track.values, i);
    if (!tangent) p.sub(from.position);
    p.applyMatrix4(transform).multiplyScalar(ratio);
    if (!tangent) p.add(to.position);
    p.toArray(track.values, i);
  }
}

export function transferClip(clip, source, target) {
  if (!target.bones.length) throw Error(tr('角色没有骨架。请先绑定或单独预览动作。', 'Rig the character first or preview the motion on its own.'));
  const pairs = mapBones(source, target);
  const facing = facingOffset(source, target);
  const tracks = [], animated = new Set(), mapped = new Set();
  const sourceHeight = source.bounds.getSize(new Vector3()).y;
  const targetHeight = target.bounds.getSize(new Vector3()).y;
  const ratio = sourceHeight > 1e-5 && targetHeight > 1e-5 ? targetHeight / sourceHeight : 1;
  for (const original of clip.tracks) {
    const {node, propertyName} = trackParts(original, source);
    if (!source.rest.has(node) || !['quaternion', 'position', 'scale'].includes(propertyName)) continue;
    animated.add(node);
    const dest = pairs.get(node);
    if (!dest) continue;
    const from = source.rest.get(node), to = target.rest.get(dest);
    const track = original.clone();
    track.name = dest.uuid + '.' + propertyName;
    if (propertyName === 'quaternion') convertRotations(track, from, to, facing);
    if (propertyName === 'position') convertPositions(track, from, to, ratio, facing);
    if (propertyName === 'scale' && node.name !== dest.name) continue;
    tracks.push(track);
    mapped.add(node);
  }
  const missing = [...animated].filter(b => !mapped.has(b)).map(b => b.name);
  if (!tracks.length || mapped.size < Math.ceil(animated.size / 2) || (animated.size > 1 && mapped.size === 1)) {
    throw Error(tr('骨架不兼容，已匹配的动作关节不足', 'Incompatible rigs. Too few animated joints matched') +
      ' (' + mapped.size + '/' + animated.size + '). ' + missing.slice(0, 5).join(', '));
  }
  return {clip: new AnimationClip(clip.name, clip.duration, tracks), mapped: mapped.size, total: animated.size, missing};
}

export function capturePreset(morphs) {
  return Object.fromEntries(morphs.map(m => [m.key, m.mesh.morphTargetInfluences[m.index]]));
}

export function applyPreset(morphs, weights) {
  let count = 0;
  for (const m of morphs) {
    const value = weights?.[m.key];
    if (Number.isFinite(value)) count++;
    m.mesh.morphTargetInfluences[m.index] = Number.isFinite(value) ? value : m.initial;
  }
  return count;
}
