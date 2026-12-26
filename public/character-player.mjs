import * as THREE from 'three';
import {OrbitControls} from './vendor/OrbitControls.js';
import {GLTFLoader} from './vendor/GLTFLoader.js';
import {FBXLoader} from './vendor/FBXLoader.js';
import {clone as cloneRig} from './vendor/SkeletonUtils.js';
import {tr, onLocaleChange} from './i18n.mjs';
import {describeAsset, transferClip, capturePreset, applyPreset, setJointMap, withJointSlot, jointKey} from './character-player-data.mjs';
import {exportCharacterClip,exportExpression} from './character-player-export.mjs';
import {jointNames} from './workshop-joints.mjs';

const slotLabels = {
  Hips: '髋部', Spine: '脊柱', Chest: '胸部', Neck: '颈部', Head: '头部',
  LeftUpperArm: '左上臂', LeftLowerArm: '左前臂', LeftHand: '左手',
  RightUpperArm: '右上臂', RightLowerArm: '右前臂', RightHand: '右手',
  LeftUpperLeg: '左大腿', LeftLowerLeg: '左小腿', LeftFoot: '左脚',
  RightUpperLeg: '右大腿', RightLowerLeg: '右小腿', RightFoot: '右脚',
};
const slotTitle = slot => tr(slotLabels[slot], slot.replace(/([a-z])([A-Z])/g, '$1 $2'));

function disposeObject(object) {
  const resources = new Set();
  object?.traverse(node => {
    if (node.skeleton) resources.add(node.skeleton);
    if (node.geometry) resources.add(node.geometry);
    for (const material of [node.material].flat()) {
      if (!material) continue;
      resources.add(material);
      for (const value of Object.values(material)) if (value?.isTexture) resources.add(value);
    }
  });
  object?.removeFromParent();
  for (const r of resources) {
    r.dispose();
    if (r.isTexture) r.image?.close?.();
  }
}

function humanoidBindings(gltf) {
  const extensions = gltf?.parser.json.extensions;
  const result = new Map();
  for (const [key, item] of Object.entries(extensions?.VRMC_vrm?.humanoid?.humanBones || {})) {
    result.set(item.node, key);
  }
  for (const item of extensions?.VRM?.humanoid?.humanBones || []) result.set(item.node, item.bone);
  return result;
}

// Decode from the selected asset only. Do not fetch absolute or relative URLs
// that happen to be referenced by an imported model.
export async function parseCharacterAsset({name, bytes, jointMap}) {
  const buffer = bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength);
  const fbx = /\.fbx$/i.test(name) || String.fromCharCode(...bytes.subarray(0, 7)) === 'Kaydara';
  const manager = new THREE.LoadingManager();
  let external = false;
  manager.setURLModifier(url => {
    if (/^(data:|blob:)/i.test(url)) return url;
    external = true;
    if (fbx) return 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRZkAAAAASUVORK5CYII=';
    throw Error(tr('请导入已内嵌贴图和缓冲区的 GLB。', 'Use a GLB with embedded textures and buffers.'));
  });
  const gltf = fbx ? null : await new GLTFLoader(manager).parseAsync(buffer, '');
  const scene = gltf ? gltf.scene : new FBXLoader(manager).parse(buffer, '');
  if (!scene) throw Error(tr('文件没有可预览的场景。', 'No scene to preview.'));
  try {
    const slots = humanoidBindings(gltf);
    const humanBones = new Map();
    const gltfNodeIds = new Map();
    // Skeleton-aware clone isolates the preview's bone transforms and morphs.
    // Preserve UUID bindings used by GLTFLoader for anonymous nodes.
    const copy = cloneRig(scene);
    const originals = [];
    scene.traverse(node => originals.push(node));
    let index = 0;
    copy.traverse(node => {
      const src = originals[index++];
      node.uuid = src.uuid;
      const nodeId = gltf?.parser.associations.get(src)?.nodes;
      if (Number.isInteger(nodeId)) gltfNodeIds.set(node, nodeId);
      const slot = slots.get(nodeId);
      if (slot) humanBones.set(node, slot);
      if (node.isLight) node.visible = false;
      if (node.isSkinnedMesh) node.frustumCulled = false;
    });
    const clips = (gltf?.animations || scene.animations || []).filter(c =>
      c.tracks.length && Number.isFinite(c.duration) && c.duration >= 0);
    const graph = describeAsset(copy, clips, humanBones, jointMap);
    if (!graph.meshes.length && !graph.bones.length) throw Error(tr('文件中没有网格或可预览的关节。', 'File contains no meshes or previewable joints.'));
    return {...graph, external, gltfNodeIds};
  } catch (error) {
    disposeObject(scene);
    throw error;
  }
}

function ui(tag, css, text) {
  const node = document.createElement(tag);
  if (css) node.className = 'mgcp-' + css;
  if (text != null) node.textContent = text;
  return node;
}

function button(text, handler, css = 'btn') {
  const node = ui('button', css, text);
  node.type = 'button';
  node.onclick = handler;
  return node;
}

function downloadGlb(bytes, filename) {
  const link = document.createElement('a');
  link.href = URL.createObjectURL(new Blob([bytes], {type:'model/gltf-binary'}));
  link.download = filename.replace(/[\\/:*?"<>|\x00-\x1f]/g, '_').slice(0, 110)+'.glb';
  link.click();
  setTimeout(() => URL.revokeObjectURL(link.href), 30000);
}

function range(label, min, max, step, current, change) {
  const input = ui('input', 'range');
  input.type = 'range';
  input.setAttribute('aria-label', label);
  Object.assign(input, {min, max, step, value: current});
  input.oninput = () => change(input.valueAsNumber);
  return input;
}

function pressed(btn, state) {
  btn.setAttribute('aria-pressed', String(Boolean(state)));
}

// Metallic glTF materials need something to reflect. A small, neutral studio
// gradient stays local and does not alter the model's own PBR properties.
function studioEnvironment() {
  const w = 128, h = 64;
  const pixels = new Uint8Array(w * h * 4);
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
    const v = y / h, u = x / w;
    const panel = v > .35 && v < .84 && (Math.abs(u - .16) < .035 || Math.abs(u - .68) < .07);
    const value = panel ? 242 : Math.round(34 + 120 * v);
    pixels.set([value - 6, value, value + 9, 255], (y * w + x) * 4);
  }
  const image = new THREE.DataTexture(pixels, w, h);
  image.mapping = THREE.EquirectangularReflectionMapping;
  image.needsUpdate = true;
  return image;
}

// Draw in world coordinates so hierarchy gaps and skeleton-only glTF nodes
// appear as well. Only actual joints are connected, never separate root chains.
function skeletonOverlay(graph) {
  const {bones, rest} = graph;
  const ids = new Map(bones.map((b, i) => [b, i]));
  const positions = new THREE.BufferAttribute(new Float32Array(bones.length * 3), 3);
  const points = new THREE.BufferGeometry().setAttribute('position', positions);
  const segments = new THREE.BufferGeometry().setAttribute('position', positions);
  const connections = [];
  bones.forEach((bone, i) => {
    const parent = rest.get(bone).ancestor;
    if (parent) connections.push(ids.get(parent), i);
  });
  segments.setIndex(connections);
  const common = {transparent: true, depthTest: false, depthWrite: false, toneMapped: false};
  const dot = (geometry, color, size) => new THREE.Points(geometry,
    new THREE.PointsMaterial({...common, color, size, sizeAttenuation: false}));
  const overlay = new THREE.Group();
  const marker = dot(new THREE.BufferGeometry().setFromPoints([new THREE.Vector3()]), 0xffa556, 10);
  overlay.add(new THREE.LineSegments(segments, new THREE.LineBasicMaterial({...common, color: 0x66d6fa})),
    dot(points, 0xc0edfa, 4), marker);
  overlay.children.forEach((child, i) => {
    child.frustumCulled = false;
    child.renderOrder = 100 + i;
  });
  return {
    overlay,
    update(selected) {
      bones.forEach((bone, i) => {
        const e = bone.matrixWorld.elements;
        positions.setXYZ(i, e[12], e[13], e[14]);
      });
      positions.needsUpdate = true;
      marker.visible = Boolean(selected);
      if (selected) marker.position.setFromMatrixPosition(selected.matrixWorld);
    },
  };
}

export function createCharacterPlayer({root, toast = () => {}, onPreset, onJointMap}) {
  const shell = ui('div', 'shell');
  const center = ui('section', 'center');
  const top = ui('div', 'tools');
  const stage = ui('div', 'stage');
  const inspector = ui('aside', 'inspect');
  const transport = ui('div', 'transport');
  const status = ui('div', 'status');
  status.setAttribute('role', 'status');
  const badge = ui('div', 'badge');
  stage.append(status, badge);
  center.append(top, stage, transport);
  shell.append(center, inspector);
  root.replaceChildren(shell);

  const scene = new THREE.Scene();
  const camera = new THREE.PerspectiveCamera(36, 1, 0.001, 1000);
  camera.position.set(0, 1, 3);
  const actor = new THREE.Group();
  const grid = new THREE.GridHelper(10, 50, 0x6588a3, 0x52606e);
  grid.material.transparent = true;
  grid.material.opacity = 0.42;
  const key = new THREE.DirectionalLight(0xfff6e9, 2.1);
  const rim = new THREE.DirectionalLight(0xc5dfff, 1.6);
  key.position.set(2, 4, 3);
  rim.position.set(-2, 2, -3);
  scene.add(new THREE.HemisphereLight(0xf1f6ff, 0x8d99ac, 1.65), key, rim, grid, actor);

  let renderer, controls, raf = 0, lastTick = 0, token = 0, disposed = false;
  let graph = null, helper = null, selected = null, sourceGlb = null, activeAsset = null;
  let activeMotion = null, mappingChanged = false;
  let mode = 'rig', name = '', loading = false, failure = '', problem = '';
  let showBones = true, gridOn = true, clips = [], index = 0, mixer, action;
  let playing = false, looping = true, rate = 1, inPlace = false, time = 0;
  let playBtn, seek, counter, boneToggle, previousSize = 0;
  const origin = new THREE.Vector3();
  const anchor = new THREE.Vector3();
  const point = new THREE.Vector3();
  const duration = () => action?.getClip().duration || 0;
  const isPlaying = () => mode === 'motion' && playing && action && duration() > 0;
  const hasSpace = () => stage.clientWidth > 0 && stage.clientHeight > 0;

  function schedule() {
    if (!raf && !disposed && renderer && !document.hidden && hasSpace()) raf = requestAnimationFrame(draw);
  }

  function resize() {
    if (!renderer || !hasSpace()) return;
    const width = stage.clientWidth, height = stage.clientHeight;
    camera.aspect = width / height;
    camera.updateProjectionMatrix();
    renderer.setSize(width, height, false);
    if (!previousSize && graph) fit();
    previousSize = width;
    lastTick = 0;
    schedule();
  }

  function frameBounds() {
    actor.updateMatrixWorld(true);
    // SkinnedMesh bounding boxes are cached. Reframe the current pose when
    // the user asks, without walking the vertex buffers on each frame.
    for (const mesh of graph.meshes) if (mesh.isSkinnedMesh) mesh.computeBoundingBox();
    const bounds = new THREE.Box3().setFromObject(actor);
    if (bounds.isEmpty()) {
      for (const b of graph.bones) bounds.expandByPoint(point.setFromMatrixPosition(b.matrixWorld));
    }
    return bounds;
  }

  function fit(direction) {
    if (!graph || !controls) return;
    const box = frameBounds();
    const size = box.getSize(new THREE.Vector3());
    const span = Math.max(size.x, size.y, size.z) || 1;
    const target = box.getCenter(new THREE.Vector3());
    if (!Number.isFinite(span + target.x + target.y + target.z)) return;
    const radius = Math.max(size.y, size.x / camera.aspect, size.z, span * 0.6) / 2;
    const distance = radius * 1.18 / Math.tan(THREE.MathUtils.degToRad(camera.fov / 2)) + size.z / 2;
    const view = direction || camera.position.clone().sub(controls.target).normalize();
    camera.position.copy(target).addScaledVector(view, distance);
    camera.near = span / 2000;
    camera.far = span * 250;
    camera.updateProjectionMatrix();
    controls.target.copy(target);
    controls.minDistance = span * 0.03;
    controls.maxDistance = span * 75;
    controls.update();
    schedule();
  }

  function syncTransport() {
    if (!seek) return;
    seek.value = time;
    counter.textContent = time.toFixed(2) + ' / ' + duration().toFixed(2) + ' s';
    const label = playing ? tr('暂停', 'Pause') : tr('播放', 'Play');
    playBtn.textContent = playing ? 'Ⅱ' : '▶';
    playBtn.title = label;
    playBtn.setAttribute('aria-label', label);
  }

  function sample(rebase = false) {
    if (!action) return;
    action.time = time;
    mixer.update(0);
    actor.position.copy(origin);
    if (rebase && graph.rootBone) graph.rootBone.getWorldPosition(anchor);
    if (inPlace && graph.rootBone) {
      graph.rootBone.getWorldPosition(point);
      actor.position.x += anchor.x - point.x;
      actor.position.z += anchor.z - point.z;
    }
    syncTransport();
  }

  function draw(now) {
    raf = 0;
    if (disposed || !hasSpace() || document.hidden) { lastTick = 0; return; }
    if (isPlaying()) {
      if (lastTick) time += Math.min(0.15, (now - lastTick) / 1000) * rate;
      lastTick = now;
      if (time >= duration()) {
        if (looping) time %= duration();
        else { time = duration(); playing = false; }
      }
      sample();
    } else lastTick = 0;
    if (helper?.overlay.visible) {
      actor.updateMatrixWorld(true);
      helper.update(selected);
    }
    renderer.render(scene, camera);
    if (isPlaying()) schedule();
  }

  function onVisibility() { lastTick = 0; schedule(); }
  const observer = new ResizeObserver(resize);
  observer.observe(stage);
  document.addEventListener('visibilitychange', onVisibility);

  function enableRenderer() {
    if (renderer) return;
    renderer = new THREE.WebGLRenderer({antialias: true, alpha: true});
    renderer.setPixelRatio(Math.min(2, window.devicePixelRatio || 1));
    renderer.outputColorSpace = THREE.SRGBColorSpace;
    renderer.toneMapping = THREE.ACESFilmicToneMapping;
    renderer.toneMappingExposure = 1.1;
    scene.environment = studioEnvironment();
    stage.prepend(renderer.domElement);
    controls = new OrbitControls(camera, renderer.domElement);
    controls.addEventListener('change', schedule);
    resize();
  }

  function stop() {
    playing = false;
    time = lastTick = 0;
    if (mixer) {
      mixer.stopAllAction();
      mixer.uncacheRoot(graph.root);
    }
    mixer = action = null;
    actor.position.copy(origin);
  }

  function resetPose() {
    for (const b of graph.bones) b.quaternion.copy(graph.rest.get(b).rotation);
  }

  function useClip(chosen, autoPlay = true) {
    stop();
    index = chosen;
    const clip = clips[index]?.clip;
    if (clip && mode === 'motion') {
      mixer = new THREE.AnimationMixer(graph.root);
      action = mixer.clipAction(clip);
      action.setLoop(THREE.LoopOnce, 1);
      action.clampWhenFinished = true;
      action.play();
      sample(true);
      playing = autoPlay && duration() > 0;
    }
    schedule();
  }

  function syncOverlay() {
    const forced = graph && !graph.meshes.length;
    if (helper) helper.overlay.visible = Boolean(showBones || forced);
    if (boneToggle) {
      pressed(boneToggle, graph?.bones.length && (showBones || forced));
      boneToggle.disabled = !graph?.bones.length || forced;
    }
    schedule();
  }

  function toolbar() {
    const frame = button(tr('居中', 'Frame'), () => fit());
    const front = button(tr('正面', 'Front'), () => fit(new THREE.Vector3(0, 0, 1)));
    const side = button(tr('侧面', 'Side'), () => fit(new THREE.Vector3(1, 0, 0)));
    const back = button(tr('背面', 'Back'), () => fit(new THREE.Vector3(0, 0, -1)));
    const floor = button(tr('地面', 'Grid'), () => {
      grid.visible = gridOn = !gridOn;
      pressed(floor, gridOn);
      schedule();
    });
    boneToggle = button(tr('骨架', 'Bones'), () => { showBones = !showBones; syncOverlay(); });
    for (const item of [frame, front, side, back, floor]) item.disabled = !graph;
    top.replaceChildren(front, side, back, frame, ui('div', 'spacer'), floor, boneToggle);
    pressed(floor, gridOn);
    syncOverlay();
  }

  function scrub(seconds) {
    playing = false;
    time = THREE.MathUtils.clamp(seconds, 0, duration());
    sample();
    schedule();
  }

  function timeline() {
    seek = null;
    transport.hidden = mode !== 'motion' || !action;
    transport.replaceChildren();
    if (transport.hidden) return;
    playBtn = button('', () => {
      playing = !playing;
      if (playing && time >= duration()) time = 0;
      lastTick = 0;
      syncTransport();
      schedule();
    }, 'play');
    const prev = button('◀│', () => scrub(time - 1 / 30));
    const next = button('│▶', () => scrub(time + 1 / 30));
    prev.title = tr('后退 1/30 秒', 'Back 1/30 s');
    next.title = tr('前进 1/30 秒', 'Forward 1/30 s');
    const loop = button(tr('循环', 'Loop'), () => { looping = !looping; pressed(loop, looping); });
    pressed(loop, looping);
    const fixed = button(tr('原地', 'In place'), () => { inPlace = !inPlace; pressed(fixed, inPlace); sample(); schedule(); });
    fixed.disabled = !graph.rootBone;
    fixed.title = tr('锁定根关节的水平位移，保留跳跃高度', 'Hold the root horizontally while preserving jump height');
    pressed(fixed, inPlace);
    const speed = ui('select', 'select');
    speed.setAttribute('aria-label', tr('播放速度', 'Playback speed'));
    for (const v of [0.25, 0.5, 0.75, 1, 1.25, 1.5, 2]) speed.add(new Option(v + '×', String(v)));
    speed.value = String(rate);
    speed.onchange = () => { rate = Number(speed.value); };
    seek = range(tr('动作时间', 'Motion time'), 0, duration(), 'any', time, scrub);
    for (const btn of [seek, playBtn, prev, next]) btn.disabled = !duration();
    counter = ui('span', 'time');
    const row = ui('div', 'row');
    row.append(prev, playBtn, next, counter, ui('div', 'spacer'), fixed, loop, speed);
    transport.append(seek, row);
    syncTransport();
  }

  function inspectorTitle(title, count) {
    const heading = ui('div', 'title');
    heading.append(ui('strong', '', title), ui('span', 'count', count));
    inspector.append(heading);
  }

  function filterList(entries, render) {
    const search = ui('input', 'search');
    search.type = 'search';
    search.placeholder = tr('按名称筛选', 'Filter by name');
    search.setAttribute('aria-label', search.placeholder);
    const body = ui('div', 'scroll');
    const rows = entries.map(render);
    const empty = ui('p', 'note', tr('没有匹配项', 'No matches'));
    empty.hidden = true;
    body.append(...rows, empty);
    search.oninput = () => {
      const query = search.value.trim().toLowerCase();
      let visible = 0;
      rows.forEach((row, i) => {
        row.hidden = !entries[i].name.toLowerCase().includes(query);
        if (!row.hidden) visible++;
      });
      empty.hidden = visible > 0;
    };
    inspector.append(search, body);
    return body;
  }

  const adjustments = new Map();

  function canEditSlots() {
    return onJointMap && activeAsset?.id?.startsWith('model-');
  }

  function refreshBoneLabels() {
    for (const row of inspector.querySelectorAll('.mgcp-bone')) {
      const i = Number(row.dataset.index), bone = graph.bones[i];
      const slot = graph.assigned.get(bone);
      const label = bone.name || '#' + (i + 1);
      row.textContent = slot ? label + ' · ' + slotTitle(slot) : label;
      row.title = '#' + (i + 1) + ' · ' + row.textContent;
      row.classList.toggle('is-assigned', Boolean(slot));
    }
  }

  function slotEditor(panel, bone) {
    const label = ui('label', 'slot', tr('人形骨位', 'Humanoid slot'));
    const select = ui('select', 'select');
    const index = graph.bones.indexOf(bone);
    const manual = graph.assigned.get(bone);
    const auto = jointNames.find(slot => jointKey(slot) === graph.rest.get(bone).key &&
      (!Object.hasOwn(graph.jointMap, slot) || slot === manual));
    select.add(new Option(tr('自动', 'Auto') + (auto ? ' · ' + slotTitle(auto) : ''), ''));
    for (const slot of jointNames) {
      const owner = graph.jointMap[slot];
      const taken = owner != null && owner !== index;
      const option = new Option(slotTitle(slot) + (taken ? ' · #' + (owner + 1) : ''), slot);
      option.disabled = taken;
      option.title = taken ? graph.bones[owner].name || '#' + (owner + 1) : slot;
      select.add(option);
    }
    select.value = manual || '';
    select.disabled = Boolean(graph.mappingPending);
    select.onchange = async () => {
      const current = graph;
      select.disabled = current.mappingPending = true;
      try {
        const mapping = withJointSlot(current, index, select.value);
        await onJointMap(activeAsset.id, mapping);
        if (current !== graph) return;
        setJointMap(current, mapping);
        mappingChanged = true;
      } catch (err) {
        if (current === graph) toast(err.message);
      } finally {
        current.mappingPending = false;
        if (current === graph && mode === 'rig') {
          refreshBoneLabels();
          const activePanel = inspector.querySelector('.mgcp-panel');
          if (activePanel) poseControls(activePanel);
          schedule();
        }
      }
    };
    label.append(select);
    panel.append(label);
  }

  function poseControls(panel) {
    panel.replaceChildren();
    const current = selected;
    if (!current) {
      panel.append(ui('p', 'note', canEditSlots()
        ? tr('选择关节标注人形骨位或试转。骨位用于动作匹配。', 'Select a joint to assign its humanoid slot for motion matching or test its rotation.')
        : tr('选择关节试转。修改仅用于预览。', 'Select a joint to test rotation. Preview only.')));
      return;
    }
    const rot = adjustments.get(current) || new THREE.Euler();
    const row = ui('div', 'row');
    const reset = button(tr('重置试转', 'Reset pose'), () => {
      adjustments.clear();
      resetPose();
      poseControls(panel);
      schedule();
    });
    const name = ui('strong', 'clipname', current.name || '—');
    name.title = current.name;
    row.append(name, ui('div', 'spacer'), reset);
    panel.append(row);
    if (canEditSlots()) slotEditor(panel, current);
    for (const axis of ['x', 'y', 'z']) {
      const line = ui('label', 'axis');
      const value = ui('output', '', Math.round(THREE.MathUtils.radToDeg(rot[axis])) + '°');
      const slider = range(current.name + ' ' + axis, -180, 180, 1, THREE.MathUtils.radToDeg(rot[axis]), degrees => {
        value.textContent = degrees + '°';
        rot[axis] = THREE.MathUtils.degToRad(degrees);
        adjustments.set(current, rot);
        current.quaternion.copy(graph.rest.get(current).rotation).multiply(new THREE.Quaternion().setFromEuler(rot));
        schedule();
      });
      line.append(ui('span', '', axis.toUpperCase()), slider, value);
      panel.append(line);
    }
    panel.append(ui('small', 'hint', tr('局部旋转偏移 · 仅预览', 'Local rotation offsets · preview only')));
  }

  function boneInspector() {
    inspectorTitle(tr('骨骼层级', 'Joint hierarchy'), graph.bones.length);
    if (!graph.bones.length) {
      inspector.append(ui('p', 'note', tr('没有检测到关节。可在左侧选择已绑定的角色，或为网格创建骨架。',
        'No joints found. Select a rigged character or create a rig for this mesh.')));
      return;
    }
    const panel = ui('div', 'panel');
    const list = filterList(graph.bones, (bone, i) => {
      const row = button(bone.name || '#' + (i + 1), () => {
        selected = bone;
        showBones = true;
        syncOverlay();
        for (const el of list.querySelectorAll('[aria-pressed="true"]')) pressed(el, false);
        pressed(row, true);
        poseControls(panel);
      }, 'bone');
      row.style.paddingInlineStart = 10 + Math.min(graph.rest.get(bone).depth, 12) * 11 + 'px';
      row.dataset.index = String(i);
      pressed(row, bone === selected);
      return row;
    });
    inspector.append(panel);
    refreshBoneLabels();
    poseControls(panel);
  }

  function expressionInspector() {
    const {morphs} = graph;
    inspectorTitle(tr('表情形态键', 'Morph targets'), morphs.length);
    if (!morphs.length) {
      inspector.append(ui('p', 'note', tr('此模型没有可调节的形态键。请导入带 BlendShape 的网格。无需全身骨架。',
        'No morph targets found. Import a mesh with blend shapes. A body rig is optional.')));
      return;
    }
    const resetters = [];
    filterList(morphs, m => {
      const label = ui('label', 'morph');
      const heading = ui('div', 'row');
      const title = ui('span', 'clipname', m.name);
      const owner = m.mesh.name || '#' + (m.ordinal + 1);
      title.title = owner + ' · ' + m.name;
      const output = ui('output');
      const current = () => m.mesh.morphTargetInfluences[m.index];
      const slider = range(title.title, Math.min(0, m.initial, current()), Math.max(1, m.initial, current()), 0.001,
        current(), value => {
          m.mesh.morphTargetInfluences[m.index] = value;
          output.textContent = value.toFixed(2);
          schedule();
        });
      const sync = () => {
        output.textContent = current().toFixed(2);
        slider.value = current();
      };
      sync();
      resetters.push(sync);
      heading.append(title, ui('span', 'spacer'), output);
      if (graph.meshes.length > 1) label.append(ui('small', 'owner', owner));
      label.append(heading, slider);
      return label;
    });
    const footer = ui('div', 'actions');
    const save = button(tr('保存预设', 'Save preset'), async () => {
      save.disabled = true;
      try { await onPreset(capturePreset(morphs)); }
      catch (err) { toast(err.message); }
      finally { save.disabled = false; }
    }, 'primary');
    save.disabled = !onPreset;
    footer.append(button(tr('恢复初始值', 'Reset'), () => {
      applyPreset(morphs, null);
      resetters.forEach(sync => sync());
      schedule();
    }), save);
    if (sourceGlb) {
      const exportBtn=button(tr('下载带表情的角色 GLB','Download GLB with expression'),()=>{
        try { downloadGlb(exportExpression(graph,sourceGlb),name.replace(/\.glb$/i,'')+'-expression'); }
        catch (err) { toast(err.message); }
      });
      exportBtn.classList.add('mgcp-expression-export');
      footer.append(exportBtn);
    }
    inspector.append(footer);
  }

  function motionInspector() {
    inspectorTitle(tr('动作片段', 'Animation clips'), clips.length);
    if (problem) inspector.append(ui('p', 'error', problem));
    if (!clips.length) {
      if (!problem) inspector.append(ui('p', 'note', tr('这个角色没有内嵌动作。请从左侧导入含动画的 GLB 或 FBX。',
        'No embedded animation. Import an animated GLB or FBX on the left.')));
      return;
    }
    const body = ui('div', 'scroll');
    const panel = ui('div', 'panel');
    function download(clip, withModel) {
      try {
        const bytes = exportCharacterClip(graph, clip, withModel ? sourceGlb : null);
        downloadGlb(bytes,(withModel ? 'Character-' : 'Motion-') + (clip.name || 'Motion'));
      } catch (error) {
        toast(error.message);
      }
    }
    function updateDetails() {
      const selectedClip = clips[index];
      panel.replaceChildren();
      if (!selectedClip) return;
      const {clip, mapped, total, missing} = selectedClip;
      panel.append(ui('strong', '', tr('片段信息', 'Clip details')),
        ui('p', 'detail', clip.duration.toFixed(2) + ' s · ' + clip.tracks.length + tr(' 条轨道', ' tracks')));
      if (total) {
        panel.append(ui('p', 'detail', tr('关节匹配 ', 'Matched joints ') + mapped + ' / ' + total));
        if (missing.length) panel.append(ui('p', 'warn', tr('未匹配 ', 'Unmatched ') + missing.slice(0, 12).join(', ') + (missing.length > 12 ? '…' : '')));
      }
      if (graph.rootBone) panel.append(ui('small', 'hint', tr('原地预览基准 ', 'In-place anchor ') + (graph.rootBone.name || '—')));
      if (graph.bones.length) {
        const exports = ui('div', 'exports');
        exports.append(button(tr('下载骨骼动作 GLB', 'Download skeletal GLB'), () => download(clip, false)));
        if (sourceGlb && selectedClip.imported) {
          exports.append(button(tr('下载角色与动作 GLB', 'Character + clip GLB'), () => download(clip, true), 'primary'));
        }
        panel.append(exports, ui('small', 'hint', tr('倍速与原地仅影响预览。', 'Speed and in-place affect preview only.')));
      }
    }
    clips.forEach(({clip, imported}, i) => {
      const entry = button('', () => {
        useClip(i);
        timeline();
        for (const item of body.children) pressed(item, item === entry);
        updateDetails();
      }, 'clip');
      const title = clip.name || tr('片段 ', 'Clip ') + (i + 1);
      entry.title = title;
      entry.append(ui('span', 'clipname', title),
        ui('small', '', (imported ? tr('导入', 'Imported') : tr('内嵌', 'Embedded')) + ' · ' + clip.duration.toFixed(2) + ' s'));
      pressed(entry, i === index);
      body.append(entry);
    });
    inspector.append(body, panel);
    updateDetails();
  }

  function refresh() {
    toolbar();
    timeline();
    inspector.replaceChildren();
    status.hidden = Boolean(graph);
    badge.hidden = !graph;
    grid.visible = Boolean(graph && gridOn);
    if (!graph) {
      status.textContent = loading ? tr('正在读取资产…', 'Loading asset…') : failure || (mode === 'motion'
        ? tr('从左侧导入角色或动作', 'Import a character or a motion on the left')
        : tr('从左侧导入或选择角色', 'Import or choose a character on the left'));
      const titles = {rig: tr('骨骼层级', 'Joint hierarchy'), motion: tr('动作片段', 'Animation clips'), expression: tr('表情形态键', 'Morph targets')};
      inspectorTitle(titles[mode], '—');
      inspector.append(ui('p', 'note', mode === 'motion'
        ? tr('动作可以单独预览。选择已绑定的角色后可查看关节匹配结果。', 'Preview a motion alone, or select a rigged character to check matching.')
        : mode === 'expression'
          ? tr('导入带形态键的头部或角色，可调整权重并保存预设。', 'Import a head or character with morph targets to adjust weights and save presets.')
          : tr('选择角色后可查看骨骼层级并试转关节。', 'Select a character to inspect the skeleton and test joint rotation.')));
      return;
    }
    badge.textContent = graph.meshes.length + tr(' 个网格', graph.meshes.length === 1 ? ' mesh' : ' meshes') +
      '  ·  ' + graph.bones.length + tr(' 个关节', graph.bones.length === 1 ? ' joint' : ' joints');
    const info = ui('div', 'asset', name);
    info.title = name;
    inspector.append(info);
    if (mode === 'rig') boneInspector();
    if (mode === 'expression') expressionInspector();
    if (mode === 'motion') motionInspector();
  }

  function clear() {
    stop();
    if (graph) disposeObject(graph.root);
    if (helper) disposeObject(helper.overlay);
    graph = helper = selected = sourceGlb = activeAsset = activeMotion = null;
    mappingChanged = false;
    clips = [];
    adjustments.clear();
    origin.set(0, 0, 0);
    actor.position.copy(origin);
    previousSize = 0;
    problem = failure = '';
  }

  function setMode(next) {
    if (disposed || next === mode) return;
    if (next === 'motion' && mappingChanged && activeMotion) {
      return load({model:{...activeAsset, jointMap:graph.jointMap}, motion:activeMotion, mode:next});
    }
    stop();
    mode = next;
    selected = null;
    showBones = mode === 'rig';
    adjustments.clear();
    if (graph) {
      resetPose();
      applyPreset(graph.morphs, null);
      if (mode === 'motion') useClip(index);
    }
    refresh();
  }

  async function load({model = null, motion = null, mode: next = 'rig', preset} = {}) {
    if (disposed) return;
    // Auditioning expressions should keep the artist's current zoom and angle.
    if (graph && preset && mode === 'expression' && next === mode && model &&
        activeAsset?.id === model.id && activeAsset.bytes === model.bytes) {
      if (!applyPreset(graph.morphs, preset)) {
        toast(tr('这个预设与当前网格不匹配。', 'This preset does not match the current mesh.'));
      }
      refresh();
      return;
    }
    const turn = ++token;
    clear();
    mode = next;
    showBones = mode === 'rig';
    const asset = model || motion;
    loading = Boolean(asset);
    refresh();
    if (!asset) return;
    let primary = null, secondary = null;
    const errors = [];
    try {
      primary = await parseCharacterAsset(asset);
      if (turn !== token) return;
      if (model && motion && model.bytes !== motion.bytes && (!model.id || model.id !== motion.id)) {
        try { secondary = await parseCharacterAsset(motion); }
        catch (error) { errors.push(error.message); }
        if (turn !== token) return;
      }
      enableRenderer();
      graph = primary;
      activeAsset = asset;
      activeMotion = model && motion;
      sourceGlb = model && /\.glb$/i.test(model.name) ? model.bytes : null;
      primary = null;
      name = asset.name;
      actor.add(graph.root);
      const bounds = frameBounds();
      const center = bounds.getCenter(new THREE.Vector3());
      const size = bounds.getSize(new THREE.Vector3());
      if (bounds.isEmpty() || !Number.isFinite(center.x + center.y + center.z + size.length())) {
        throw Error(tr('无法确定角色尺寸。', 'Cannot determine the character bounds.'));
      }
      origin.set(-center.x, -bounds.min.y, -center.z);
      actor.position.copy(origin);
      grid.scale.setScalar((Math.max(size.x, size.y, size.z) || 1) / 2);
      if (graph.bones.length) {
        helper = skeletonOverlay(graph);
        scene.add(helper.overlay);
      }
      if (secondary) {
        if (!secondary.clips.length) errors.push(tr('导入文件中没有动画片段。', 'The imported file contains no animation.'));
        for (const clip of secondary.clips) {
          try { clips.push({...transferClip(clip, secondary, graph), imported: true}); }
          catch (error) { errors.push((clip.name || motion.name) + ' · ' + error.message); }
        }
      }
      const failedMotion = errors.length && !clips.length;
      clips.push(...graph.clips.map(clip => ({clip, imported: !model})));
      problem = errors.slice(0, 3).join('\n');
      if (problem) toast(problem);
      if (graph.external) toast(tr('外部贴图未加载。请使用内嵌贴图的模型。', 'External textures skipped. Use a model with embedded textures.'));
      if (mode === 'expression' && preset && !applyPreset(graph.morphs, preset)) {
        toast(tr('这个预设与当前网格不匹配。', 'This preset does not match the current mesh.'));
      }
      useClip(failedMotion ? -1 : 0);
      fit(new THREE.Vector3(0, 0.045, 1).normalize());
    } catch (error) {
      if (turn !== token) return;
      clear();
      failure = tr('预览失败 · ', 'Preview failed · ') + error.message;
      toast(failure);
    } finally {
      if (primary) disposeObject(primary.root);
      if (secondary) disposeObject(secondary.root);
      if (turn === token) {
        loading = false;
        refresh();
      }
    }
  }

  const unsubscribe = onLocaleChange(refresh);
  refresh();
  return {
    load, setMode,
    expressionKeys(modelId) {
      // A model switch can leave the previous preview visible while loading.
      if (disposed || loading || mode !== 'expression' || activeAsset?.id !== modelId) return null;
      return graph?.morphs.map(m => m.key) ?? null;
    },
    dispose() {
      if (disposed) return;
      disposed = true;
      token++;
      cancelAnimationFrame(raf);
      observer.disconnect();
      unsubscribe();
      document.removeEventListener('visibilitychange', onVisibility);
      controls?.dispose();
      clear();
      disposeObject(grid);
      scene.environment?.dispose();
      renderer?.dispose();
      shell.remove();
    },
  };
}
