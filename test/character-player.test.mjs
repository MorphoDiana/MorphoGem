import test from 'node:test';
import assert from 'node:assert/strict';
import {registerHooks} from 'node:module';
import * as THREE from '../public/vendor/three.module.js';
import {describeAsset, transferClip, capturePreset, applyPreset, jointKey, setJointMap, withJointSlot} from '../public/character-player-data.mjs';
import {exportCharacterClip,exportExpression} from '../public/character-player-export.mjs';

// Match public/index.html's browser import map when testing vendored loaders.
const url = new URL('../public/vendor/three.module.js', import.meta.url).href;
const hooks = registerHooks({resolve(s, c, next) {
  return s === 'three' ? {url, shortCircuit: true} : next(s, c);
}});
const {parseCharacterAsset} = await import('../public/character-player.mjs').finally(() => hooks.deregister());

function fixture({skin = true, motionOnly = false} = {}) {
  const blocks = [], views = [], accessors = [];
  let offset = 0;
  const add = (typed, type, count, extras = {}) => {
    const index = views.length;
    views.push({buffer: 0, byteOffset: offset, byteLength: typed.byteLength});
    blocks.push(Buffer.from(typed.buffer));
    offset += typed.byteLength;
    accessors.push({bufferView: index, componentType: typed instanceof Float32Array ? 5126 : 5121, type, count, ...extras});
    return index;
  };
  const position = add(new Float32Array([-.4,0,0, .4,0,0, 0,1,0]), 'VEC3', 3, {min:[-.4,0,0],max:[.4,1,0]});
  const joints = add(new Uint8Array([0,0,0,0, 0,0,0,0, 1,0,0,0]), 'VEC4', 3);
  const weights = add(new Float32Array([1,0,0,0, 1,0,0,0, 1,0,0,0]), 'VEC4', 3);
  const shift = add(new Float32Array([0,0,0, 0,0,0, .4,0,0]), 'VEC3', 3, {min:[0,0,0],max:[.4,0,0]});
  const input = add(new Float32Array([0,1]), 'SCALAR', 2, {min:[0], max:[1]});
  const output = add(new Float32Array([0,0,0,1, 0,0,.70710678,.70710678]), 'VEC4', 2);
  const root = add(new Float32Array([0,0,0, 1,.25,0]), 'VEC3', 2);
  const json = {
    asset:{version:'2.0'}, scene:0, scenes:[{nodes:motionOnly ? [0] : [0,2]}],
    nodes:[{name:'Hips',children:[1]},{name:'Chest',translation:[0,1,0]}],
    animations:[{name:'Turn', samplers:[{input,output},{input,output:root}],
      channels:[{sampler:0,target:{node:1,path:'rotation'}},{sampler:1,target:{node:0,path:'translation'}}]}],
    buffers:[{byteLength:offset}], bufferViews:views, accessors,
  };
  if (!motionOnly) {
    const attributes = {POSITION:position};
    json.nodes.push({name:'Body',mesh:0});
    if (skin) {
      Object.assign(attributes, {JOINTS_0:joints,WEIGHTS_0:weights});
      json.nodes[2].skin = 0;
      json.skins = [{joints:[0,1]}];
    }
    json.meshes = [{primitives:[{attributes,targets:[{POSITION:shift}]}],weights:[.25],extras:{targetNames:['Smile']}}];
  }
  const str = JSON.stringify(json);
  const j = Buffer.from(str.padEnd(Math.ceil(str.length/4)*4));
  const header = Buffer.alloc(20), bin = Buffer.alloc(8);
  header.write('glTF');
  header.writeUInt32LE(2,4);
  header.writeUInt32LE(28+j.length+offset,8);
  header.writeUInt32LE(j.length,12);
  header.write('JSON',16);
  bin.writeUInt32LE(offset,0);
  bin.write('BIN',4);
  return Buffer.concat([header,j,bin,...blocks]);
}

test('GLB preview reads embedded skinned animation and named morphs from a sliced byte view', async () => {
  const payload = fixture();
  const padded = Buffer.concat([Buffer.alloc(23),payload,Buffer.alloc(13)]);
  const bytes = padded.subarray(23,23+payload.byteLength);
  const asset = await parseCharacterAsset({name:'hero.glb', bytes});
  assert.equal(asset.clips[0].name,'Turn');
  assert.equal(asset.clips[0].duration,1);
  assert.equal(asset.meshes[0].skeleton.bones[1],asset.bones[1]);
  assert.equal(asset.morphs[0].name,'Smile');
  applyPreset(asset.morphs, {[asset.morphs[0].key]:.95});
  assert.equal(asset.meshes[0].morphTargetInfluences[0],.95);
  const mixer = new THREE.AnimationMixer(asset.root);
  mixer.clipAction(asset.clips[0]).play();
  mixer.setTime(.5);
  assert.equal(asset.bones[0].position.x,.5);
  assert.ok(Math.abs(asset.bones[1].rotation.z-Math.PI/4)<1e-5);
  assert.deepEqual(bytes,payload);
});

test('GLB without a mesh or skin still has a usable motion skeleton', async () => {
  const source = await parseCharacterAsset({name:'turn.glb',bytes:fixture({motionOnly:true})});
  assert.deepEqual(source.bones.map(b=>b.name),['Hips','Chest']);
  assert.equal(source.rootBone,source.bones[0]);
  assert.equal(source.rest.get(source.bones[1]).depth,1);
  const model = await parseCharacterAsset({name:'hero.glb',bytes:fixture()});
  const result = transferClip(source.clips[0],source,model);
  assert.equal(result.mapped,2);
  assert.equal(result.total,2);
  assert.equal(result.clip.tracks[0].name,model.bones[1].uuid+'.quaternion');
  const staticFace = await parseCharacterAsset({name:'face.glb',bytes:fixture({skin:false})});
  assert.throws(()=>transferClip(source.clips[0],source,staticFace));
});

function makeRig(names, scale = 1, angle = 0) {
  const root = new THREE.Group();
  root.scale.setScalar(scale);
  let parent = root;
  for (const [i,name] of names.entries()) {
    const joint = new THREE.Bone();
    joint.name = name;
    joint.position.y = i ? 1 : 0;
    if (i === names.length-1) joint.rotation.x = angle;
    parent.add(joint);
    parent = joint;
  }
  return describeAsset(root,[]);
}
function rot(name) {
  return new THREE.QuaternionKeyframeTrack(name+'.quaternion',[0,1],[0,0,0,1, 0,0,1,0]);
}

test('same-name custom bones win over semantic aliases and retain authored motion', () => {
  const src = makeRig(['pivot','LeftArm','Rotator_FX']);
  const dst = makeRig(['pivot','LeftUpperArm','LeftArm','Rotator_FX']);
  const clip = new THREE.AnimationClip('custom',1,[rot('LeftArm'),rot('Rotator_FX')]);
  const mapped = transferClip(clip,src,dst);
  assert.deepEqual(mapped.clip.tracks.map(t=>t.name),dst.bones.slice(2).map(b=>b.uuid+'.quaternion'));
  assert.equal(clip.tracks[0].name,'LeftArm.quaternion');
  assert.equal(jointKey('LowerArm.R'),'rightlowerarm');
  assert.equal(jointKey('J_Bip_L_ForeArm'),'leftlowerarm');
  assert.equal(jointKey('mixamorigLeftUpLeg'),'leftupperleg');
});

test('explicit slots override exact matches on either rig and automatic matching returns on release', () => {
  const source = makeRig(['Hips','LeftUpperArm','Tip']);
  const target = makeRig(['Hips','LeftUpperArm','Socket','Tip']);
  const clip = new THREE.AnimationClip('arm',1,[rot('Hips'),rot('LeftUpperArm'),rot('Tip')]);
  const names = () => transferClip(clip,source,target).clip.tracks.map(track=>target.byId.get(track.name.split('.')[0]).name);
  assert.deepEqual(names(),['Hips','LeftUpperArm','Tip']);
  setJointMap(target,withJointSlot(target,2,'LeftUpperArm'));
  assert.deepEqual(names(),['Hips','Socket','Tip']);
  assert.equal(target.slots.get('leftupperarm'),target.bones[2]);
  setJointMap(target,withJointSlot(target,2,''));
  assert.deepEqual(names(),['Hips','LeftUpperArm','Tip']);
  setJointMap(source,{Head:1});
  setJointMap(target,{Head:2});
  assert.deepEqual(names(),['Hips','Socket','Tip']);
  assert.deepEqual(target.bones.map(b=>b.name),['Hips','LeftUpperArm','Socket','Tip']);
  assert.equal(clip.tracks[1].name,'LeftUpperArm.quaternion');
});

test('stable indices resolve duplicate target names, reject ambiguous assignments and never mutate the previous map', () => {
  const source = makeRig(['Hips','Head']);
  const target = makeRig(['Origin','Unnamed','Unnamed']);
  const clip = new THREE.AnimationClip('nod',1,[rot('Hips'),rot('Head')]);
  const slots = Object.freeze({Hips:0,Head:2});
  setJointMap(target,slots);
  assert.equal(target.rootBone,target.bones[0]);
  assert.equal(transferClip(clip,source,target).clip.tracks[1].name,target.bones[2].uuid+'.quaternion');
  assert.throws(()=>withJointSlot(target,1,'Head'));
  assert.deepEqual(withJointSlot(target,2,'Neck'),{Hips:0,Neck:2});
  for (const invalid of [{Hips:-1},{Hips:3},{Head:0,Chest:0},{Tail:1},{Spine:1.5},[]]) {
    assert.throws(()=>setJointMap(target,invalid));
  }
  assert.deepEqual(target.jointMap,slots);
  assert.equal(target.slots.get('head'),target.bones[2]);
});

test('saved joint indices survive GLB reload, including pure motion source and in-place anchor', async () => {
  const model = await parseCharacterAsset({name:'actor.glb',bytes:fixture(),jointMap:{Hips:1,Chest:0}});
  const motion = await parseCharacterAsset({name:'clip.glb',bytes:fixture({motionOnly:true}),jointMap:{Chest:1}});
  assert.equal(model.rootBone,model.bones[1]);
  assert.equal(motion.assigned.get(motion.bones[1]),'Chest');
  const result = transferClip(motion.clips[0],motion,model);
  assert.equal(result.clip.tracks[0].name,model.bones[0].uuid+'.quaternion');
  assert.equal(result.clip.tracks[1].name,model.bones[1].uuid+'.position');
});

test('rest frame conversion keeps target bind rotation and compensates different unit scales', () => {
  const src = makeRig(['mixamorigHips','mixamorigLeftArm'],.01);
  const dst = makeRig(['pelvis','upperarm_l'],1,.8);
  const clip = new THREE.AnimationClip('walk',1,[
    rot('mixamorigLeftArm'),
    new THREE.VectorKeyframeTrack('mixamorigHips.position',[0,1],[0,0,0,1,.5,2]),
  ]);
  const mapped = transferClip(clip,src,dst);
  const [q,p] = mapped.clip.tracks;
  assert.ok(new THREE.Quaternion().fromArray(q.values).angleTo(dst.bones[1].quaternion)<.001);
  assert.deepEqual([...p.values],[0,0,0,1,.5,2]);
  assert.deepEqual([...clip.tracks[0].values],[0,0,0,1,0,0,1,0]);
  assert.equal(dst.rootBone.position.x,0);
});

test('retargeting respects anatomical yaw in a baked skeleton or armature, including opposite forward axes', () => {
  const up = new THREE.Vector3(0,1,0);
  function facingRig(yaw, baked, pair) {
    const root = new THREE.Group();
    if (!baked) root.rotation.y = yaw;
    function add(parent,name,x,y) {
      const bone = new THREE.Bone();
      bone.name = name;
      bone.position.set(x,y,0);
      if (baked) bone.position.applyAxisAngle(up,yaw);
      parent.add(bone);
      return bone;
    }
    const hips = add(root,'Hips',0,1);
    add(hips,'Left'+pair,.12,0);
    add(hips,'Right'+pair,-.12,0);
    const arm = add(hips,'ArmPivot',-.2,.6);
    add(arm,'HandTip',-.5,0);
    return describeAsset(root,[]);
  }
  const clip = new THREE.AnimationClip('raise',1,[
    new THREE.QuaternionKeyframeTrack('ArmPivot.quaternion',[0,1],[0,0,0,1,0,0,-Math.SQRT1_2,Math.SQRT1_2]),
    new THREE.VectorKeyframeTrack('Hips.position',[0,1],[0,1,0,0,1.25,1]),
  ]);
  for (const pair of ['UpperLeg','Shoulder','UpperArm']) {
    const source = facingRig(.7,false,pair);
    for (const yaw of [0,Math.PI,.7-Math.PI,Math.PI/2,-.22]) {
      for (const baked of [false,true]) {
        const actor = facingRig(yaw,baked,pair);
        const mapped = transferClip(clip,source,actor);
        const mixer = new THREE.AnimationMixer(actor.root);
        const action = mixer.clipAction(mapped.clip).play();
        action.time = 1;
        mixer.update(0);
        const world = name=>actor.byName.get(name).getWorldPosition(new THREE.Vector3());
        const expected = new THREE.Vector3(0,1.25,1).applyAxisAngle(up,yaw);
        assert.ok(world('Hips').distanceTo(expected)<1e-5, 'forward travel should follow target yaw');
        const hand = world('HandTip').sub(world('ArmPivot'));
        assert.ok(hand.distanceTo(new THREE.Vector3(0,.5,0))<1e-5, 'arm should rise for any target yaw');
      }
    }
  }
});

test('ambiguous and insufficient maps fail instead of playing the wrong clip', () => {
  const src = makeRig(['Hips','LeftArm','RightArm']);
  const bad = makeRig(['Hips','Rotor','Socket']);
  const full = new THREE.AnimationClip('body',1,[rot('Hips'),rot('LeftArm'),rot('RightArm')]);
  assert.throws(()=>transferClip(full,src,bad),/1\/3/);
  const duplicate = makeRig(['Hips','LeftUpperArm','upperarm_l']);
  assert.throws(()=>transferClip(new THREE.AnimationClip('arm',1,[rot('LeftArm')]),src,duplicate),/0\/1/);
  const partial = makeRig(['Hips','LeftArm','Other']);
  assert.deepEqual(transferClip(full,src,partial).missing,['RightArm']);
});

test('expression presets keep same-named shapes on separate meshes independent and restore imported defaults', () => {
  const root = new THREE.Group();
  for (const v of [.1,.2]) {
    const mesh = new THREE.Mesh();
    mesh.morphTargetDictionary = {Smile:0};
    mesh.morphTargetInfluences = [v];
    root.add(mesh);
  }
  const {morphs} = describeAsset(root,[]);
  const saved = capturePreset(morphs);
  assert.equal(Object.keys(saved).length,2);
  saved[morphs[0].key] = .8;
  saved[morphs[1].key] = .3;
  assert.equal(applyPreset(morphs,JSON.parse(JSON.stringify(saved))),2);
  assert.deepEqual(capturePreset(morphs),saved);
  applyPreset(morphs,null);
  assert.deepEqual(Object.values(capturePreset(morphs)),[.1,.2]);
  assert.equal(applyPreset(morphs,{[morphs[1].key]:Infinity}),0);
  assert.deepEqual(Object.values(capturePreset(morphs)),[.1,.2]);
});

test('expression export sets instance weights and retains the original geometry, clips, skin and shared defaults',async()=>{
  for (const skin of [true,false]) {
    const bytes=fixture({skin});
    const graph=await parseCharacterAsset({name:'actor.glb',bytes});
    applyPreset(graph.morphs,{[graph.morphs[0].key]:.78});
    const saved=exportExpression(graph,bytes);
    const reloaded=await parseCharacterAsset({name:'expression.glb',bytes:saved});
    assert.equal(reloaded.morphs[0].initial,.78);
    assert.equal(reloaded.clips[0].name,'Turn');
    assert.equal(!!reloaded.meshes[0].isSkinnedMesh,skin);
    assert.deepEqual(bytes,fixture({skin}));
    const end=20+new DataView(saved.buffer).getUint32(12,true);
    const doc=JSON.parse(new TextDecoder().decode(saved.subarray(20,end)));
    assert.deepEqual(doc.meshes[0].weights,[.25]);
    assert.deepEqual(Buffer.from(saved.subarray(end+8)),bytes.subarray(28+bytes.readUInt32LE(12)));
  }
});

test('skeletal GLB round trip uses rest transforms even when downloaded mid-playback', async () => {
  const graph = await parseCharacterAsset({name:'hero.glb',bytes:fixture()});
  const mixer = new THREE.AnimationMixer(graph.root);
  mixer.clipAction(graph.clips[0]).play();
  mixer.setTime(.5);
  const bytes = exportCharacterClip(graph,graph.clips[0]);
  assert.equal(graph.rootBone.position.x,.5);
  const loaded = await parseCharacterAsset({name:'motion.glb',bytes});
  assert.equal(loaded.meshes.length,0);
  assert.deepEqual(loaded.bones.map(b=>b.name),['Hips','Chest']);
  assert.equal(loaded.rootBone.position.x,0);
  assert.equal(loaded.clips[0].name,'Turn');
  const replay = new THREE.AnimationMixer(loaded.root);
  replay.clipAction(loaded.clips[0]).play();
  replay.setTime(.5);
  assert.equal(loaded.rootBone.position.x,.5);
  assert.ok(Math.abs(loaded.bones[1].rotation.z-Math.PI/4)<1e-5);
});

test('appending a retargeted clip preserves all original buffers and named animation channels', async () => {
  const payload = fixture(), copy = Buffer.from(payload);
  const actor = await parseCharacterAsset({name:'actor.glb',bytes:payload});
  const source = await parseCharacterAsset({name:'motion.glb',bytes:fixture({motionOnly:true})});
  const {clip} = transferClip(source.clips[0],source,actor);
  const animated = Buffer.from(exportCharacterClip(actor,clip,payload));
  assert.deepEqual(copy,payload);
  const binStart = bytes=>28+bytes.readUInt32LE(12);
  const original = payload.subarray(binStart(payload));
  assert.deepEqual(animated.subarray(binStart(animated),binStart(animated)+original.length),original);
  const loaded = await parseCharacterAsset({name:'result.glb',bytes:animated});
  assert.deepEqual(loaded.clips.map(c=>c.name),['Turn','Turn_2']);
  assert.equal(loaded.morphs[0].name,'Smile');
  assert.equal(loaded.meshes[0].skeleton.bones.length,2);
  const replay = new THREE.AnimationMixer(loaded.root);
  replay.clipAction(loaded.clips[1]).play();
  replay.setTime(.25);
  assert.equal(loaded.rootBone.position.x,.25);
});
