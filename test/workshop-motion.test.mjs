import test from 'node:test';
import assert from 'node:assert/strict';
import {registerHooks} from 'node:module';
import {AnimationMixer, Euler, Matrix4, Quaternion, Vector3} from '../public/vendor/three.module.js';
import {compilePoses, compileVideo, jointNames, jointTestMotion, referenceFigure} from '../public/workshop-motion.mjs';
import {transferClip} from '../public/character-player-data.mjs';
import {exportCharacterClip} from '../public/character-player-export.mjs';

// Use the same loader and bindings as the player. A JSON-only assertion would
// miss a bad inverse bind matrix, misaligned attributes or unplayable tracks.
const url = new URL('../public/vendor/three.module.js', import.meta.url).href;
const hooks = registerHooks({resolve(s, c, next) {
  return s === 'three' ? {url, shortCircuit:true} : next(s,c);
}});
const {parseCharacterAsset} = await import('../public/character-player.mjs').finally(() => hooks.deregister());
const read = bytes => parseCharacterAsset({name:'test.glb', bytes});
const near = (actual, expected, eps=1e-5) => assert.ok(Math.abs(actual-expected) < eps, actual+' ≠ '+expected);
const sameVector = (actual, expected) => near(actual.distanceTo(new Vector3(...expected)),0);
const joint = (asset,name) => asset.byName.get(name);
const qAt = (track,index) => new Quaternion().fromArray(track.values,index*4);
const rotation = (asset,name) => asset.clips[0].tracks.find(t=>t.name===name+'.quaternion');

function sampler(asset,clip = asset.clips[0]) {
  const mixer = new AnimationMixer(asset.root);
  const action = mixer.clipAction(clip).play();
  return time => {
    action.time = time;
    mixer.update(0);
    asset.root.updateMatrixWorld(true);
  };
}

test('reference GLB has a complete humanoid hierarchy, valid inverse binds and normalized skin weights', async () => {
  const asset = await read(referenceFigure());
  assert.equal(asset.bones.length,17);
  assert.equal(new Set(jointNames).size,17);
  assert.deepEqual(asset.bones.map(b=>b.name).sort(),[...jointNames].sort());
  assert.equal(asset.clips.length,0);
  assert.equal(asset.rootBone.name,'Hips');
  assert.equal(joint(asset,'LeftHand').parent.name,'LeftLowerArm');
  assert.equal(joint(asset,'RightLowerLeg').parent.name,'RightUpperLeg');
  const mesh = asset.meshes[0];
  assert.ok(mesh.isSkinnedMesh);
  const {skinIndex,skinWeight,position} = mesh.geometry.attributes;
  assert.equal(skinIndex.count,position.count);
  assert.equal(skinWeight.count,position.count);
  const covered = new Set();
  for (let i=0;i<position.count;i++) {
    const bone = skinIndex.getX(i);
    covered.add(bone);
    if (bone >= asset.bones.length || skinWeight.getX(i)!==1 ||
        skinWeight.getY(i) || skinWeight.getZ(i) || skinWeight.getW(i)) assert.fail('invalid skinned vertex '+i);
  }
  assert.equal(covered.size,17);
  for (const [i,bone] of mesh.skeleton.bones.entries()) {
    const product = new Matrix4().multiplyMatrices(bone.matrixWorld,mesh.skeleton.boneInverses[i]);
    const identity = new Matrix4();
    product.elements.forEach((v,index)=>near(v,identity.elements[index]));
  }
});

test('joint check animates the right hand then the left knee on the real reference mesh and returns to neutral', async () => {
  const actor = await read(referenceFigure());
  const motion = await read(jointTestMotion());
  assert.equal(motion.meshes.length,0);
  assert.equal(motion.clips[0].duration,4);
  const match = transferClip(motion.clips[0],motion,actor);
  assert.equal(match.mapped,17);
  assert.deepEqual(match.missing,[]);
  const mesh = actor.meshes[0];
  const sample = sampler(actor,match.clip);
  const vertex = name => {
    const slot = mesh.skeleton.bones.findIndex(b=>b.name===name);
    const index = mesh.geometry.attributes.skinIndex.array.findIndex((n,i)=>i%4===0 && n===slot) / 4;
    return mesh.getVertexPosition(index,new Vector3());
  };
  sample(0);
  const hand = vertex('RightHand'), foot = vertex('LeftFoot');
  sample(1.2);
  assert.ok(vertex('RightHand').y > hand.y + .25);
  near(vertex('LeftFoot').distanceTo(foot),0);
  sample(3.2);
  assert.ok(vertex('LeftFoot').distanceTo(foot) > .1);
  sample(4);
  near(vertex('LeftFoot').distanceTo(foot),0);
  near(vertex('RightHand').distanceTo(hand),0);
  const output = await read(exportCharacterClip(actor,match.clip));
  assert.equal(output.rootBone.name,'Hips');
  assert.equal(output.clips[0].tracks.length,18);
});

test('pose plans use local XYZ degrees, hip-relative offsets and continuous quaternion signs across ±180°', async () => {
  const poses = [
    {time:0,rotations:{Chest:[0,170,0]}},
    {time:1,root:[2,.3,-.4],rotations:{Chest:[0,-170,0],LeftLowerArm:[20,30,-62]}},
    {time:30,root:[30,0,0],rotations:{}},
  ];
  const snapshot = structuredClone(poses);
  const actor = await read(compilePoses({name:'转身 · 轻',poses}));
  assert.deepEqual(poses,snapshot);
  const clip = actor.clips[0];
  assert.equal(clip.name,'转身 · 轻');
  assert.equal(clip.duration,30);
  assert.equal(clip.tracks.length,18);
  const chest = rotation(actor,'Chest');
  assert.ok(qAt(chest,0).dot(qAt(chest,1))>0);
  const sample = sampler(actor);
  sample(.5);
  sameVector(actor.rootBone.position,[1,1.10,-.2]);
  near(Math.abs(joint(actor,'Chest').quaternion.y),1);
  sample(1);
  const expected = new Quaternion().setFromEuler(new Euler(...[20,30,-62].map(a=>a*Math.PI/180),'XYZ'));
  near(Math.abs(joint(actor,'LeftLowerArm').quaternion.dot(expected)),1);
  near(Math.abs(joint(actor,'RightHand').quaternion.w),1);
});

test('pose compiler rejects invalid timing, unknown joints, invalid rotations, invalid root and motionless plans', () => {
  const first = {time:0,rotations:{}};
  const last = {time:1,rotations:{Head:[2,0,0]}};
  for (const candidate of [
    undefined, [], [first], Array.from({length:101},(_,time)=>({...last,time:time*.2})),
    [{...first,time:.1},last], [first,{...last,time:0}], [first,{...last,time:.001}],
    [first,last,{...last,time:.4}], [first,{...last,time:30.1}], [first,{...last,time:NaN}],
    [first,{...last,rotations:{tail:[0,0,0]}}], [first,{...last,rotations:{Head:[0,1]}}],
    [first,{...last,rotations:{Head:[NaN,0,1]}}], [first,{...last,rotations:{Head:[0,361,1]}}],
    [first,{...last,root:[0,0,31]}], [first,{...last,root:['1',1,2]}], [first,{...first,time:1}],
  ]) assert.throws(()=>compilePoses({poses:candidate}),/姿势|poses/i);
  assert.ok(compilePoses({poses:[first,{...last,time:.01}]}).length>0);
  // 0.05 + 0.01 rounds just above 0.06 in binary floating point.
  assert.ok(compilePoses({poses:[first,{...last,time:.05},{...first,time:.06}]}).length>0);
  assert.throws(()=>compilePoses({poses:[first,{...last,time:.05},{...first,time:.0599}]}));
});

// Anatomical points in a Y-up, +Z-facing frame. Convert to the detector's
// coordinate system after yawing the entire body and moving it in space.
function skeletonPoints({yaw=0,raised=false,shift=[0,0,0]}={}) {
  const out = Array.from({length:33},()=>({x:0,y:0,z:0,visibility:1}));
  const put = (i,x,y,z=0) => {
    const p = new Vector3(x,y,z).applyAxisAngle(new Vector3(0,1,0),yaw).add(new Vector3(...shift));
    out[i] = {x:p.x,y:-p.y,z:-p.z,visibility:.95};
  };
  for (let side=0;side<2;side++) {
    const sign = side ? -1:1;
    put(7+side,sign*.07,.72);
    put(11+side,sign*.2,.5);
    put(13+side,sign*.5,.5);
    put(15+side,sign*.8,.5);
    put(19+side,sign*.9,.5);
    put(23+side,sign*.1,0);
    put(25+side,sign*.1,-.4);
    put(27+side,sign*.1,-.8);
    put(31+side,sign*.1,-.8,.14);
  }
  if (raised) {
    put(13,.2,.8);
    put(15,.2,.8,.3);
    put(19,.2,.8,.4);
  }
  return out;
}

test('video solver keeps world yaw, solves elbow in the rotated parent frame and removes camera translation', async () => {
  const yaw = Math.PI/3;
  const frames = [7,7.25,7.75].map((time,i)=>({time,points:skeletonPoints({yaw,raised:true,shift:[i,10+i,-2]})}));
  const initial = structuredClone(frames);
  const actor = await read(compileVideo(frames));
  assert.deepEqual(frames,initial);
  const {tracks,duration} = actor.clips[0];
  near(duration,.75);
  assert.deepEqual([...tracks[0].times],[0,.25,.75]);
  const sample = sampler(actor);
  for (const time of [0,.25,.75]) {
    sample(time);
    sameVector(actor.rootBone.position,[0,.95,0]);
    const world = name=>joint(actor,name).getWorldQuaternion(new Quaternion());
    const x = ()=>new Vector3(1,0,0);
    sameVector(x().applyQuaternion(world('Hips')),[Math.cos(yaw),0,-Math.sin(yaw)]);
    sameVector(x().applyQuaternion(world('LeftUpperArm')),[0,1,0]);
    sameVector(x().applyQuaternion(world('LeftLowerArm')),[Math.sin(yaw),0,Math.cos(yaw)]);
    sameVector(x().applyQuaternion(world('RightUpperArm')),[Math.cos(yaw),0,-Math.sin(yaw)]);
    near(Math.abs(joint(actor,'LeftLowerLeg').quaternion.w),1);
  }
  for (const track of tracks.slice(1)) for (let i=0;i<track.times.length;i++) near(qAt(track,i).length(),1);
});

test('video solver holds a hidden joint, then smooths the first recovered frame', async () => {
  const hidden = skeletonPoints({raised:true});
  hidden[13].visibility = .01;
  const actor = await read(compileVideo([
    {time:0,points:skeletonPoints()},{time:.1,points:hidden},
    {time:.2,points:skeletonPoints({raised:true})},{time:.3,points:skeletonPoints({raised:true})},
  ]));
  const arm = rotation(actor,'LeftUpperArm');
  near(qAt(arm,0).angleTo(qAt(arm,1)),0);
  const angle = i=>qAt(arm,i).angleTo(new Quaternion());
  assert.ok(angle(2)>0 && angle(2)<angle(3) && angle(3)<Math.PI/2);
  near(qAt(rotation(actor,'RightUpperArm'),3).angleTo(new Quaternion()),0);
});

test('video solver discards malformed and duplicate frames, enforces minimum observations and duration', async () => {
  const frame = time=>({time,points:skeletonPoints()});
  const invalid = frame(.4);
  invalid.points[25].x = Infinity;
  const good = [frame(.1),frame(.3),frame(.5)];
  const malformed = [{time:.2,points:[]},invalid,frame(NaN),frame(.3),frame(.1)];
  const actor = await read(compileVideo([...good.slice(0,2),...malformed,good[2]]));
  const times = actor.clips[0].tracks[0].times;
  assert.equal(times.length,3);
  near(times[0],0);
  near(times[1],.2);
  near(times[2],.4);
  assert.throws(()=>compileVideo([...good.slice(0,2),...malformed]),/姿势|poses/i);
  assert.throws(()=>compileVideo([frame(0),frame(1),frame(32)]),/姿势|poses/i);
});
