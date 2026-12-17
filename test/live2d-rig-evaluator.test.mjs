// MorphoGem Package 3 — Rig Evaluator & Head Morph Edge-Case Unit Tests (node:test, zero deps)
import test from 'node:test';
import assert from 'node:assert/strict';

import {
  IDENTITY,
  boneRegions,
  deformLayer,
  evaluateBones,
  evaluateChannels,
} from '../public/live2d/rig-evaluator.mjs';
import { HEAD_MORPH_PADDING, MultiViewHeadMorph } from '../public/live2d/head-morph.mjs';

const DEG = Math.PI / 180;

test('rotation binding: explicit unit "deg" always converts small outputRange <= 1.6 to radians', () => {
  // The T-Pose footgun: outputRange [0, 1.2] would be misread as 1.2 rad without unit.
  for (const unit of ['deg', 'degree', 'degrees', 'DEG', ' Degrees ']) {
    const c = evaluateChannels(
      [{ param: 'ParamTilt', property: 'rotation', unit, inputRange: [0, 1], outputRange: [0, 1.2] }],
      { ParamTilt: 1 },
      { ParamTilt: 0 }
    );
    assert.ok(
      Math.abs(c.rotation - 1.2 * DEG) < 1e-9,
      `unit=${unit}: expected ${1.2 * DEG}, got ${c.rotation}`
    );
  }
});

test('rotation binding: explicit unit "rad" keeps raw radians even when large', () => {
  for (const unit of ['rad', 'radian', 'radians', 'RAD', ' Radians ']) {
    const c = evaluateChannels(
      [{ param: 'ParamTilt', property: 'rotation', unit, inputRange: [0, 1], outputRange: [0, 5.0] }],
      { ParamTilt: 1 },
      { ParamTilt: 0 }
    );
    assert.ok(Math.abs(c.rotation - 5.0) < 1e-9, `unit=${unit}: expected 5.0, got ${c.rotation}`);
  }
});

test('rotation binding: omitted or empty unit preserves legacy <=1.6 rad / >1.6 deg heuristic', () => {
  const small = evaluateChannels(
    [{ param: 'ParamA', property: 'rotation', inputRange: [0, 1], outputRange: [0, 1.2] }],
    { ParamA: 1 },
    { ParamA: 0 }
  );
  assert.ok(Math.abs(small.rotation - 1.2) < 1e-9, `expected 1.2 rad, got ${small.rotation}`);

  const large = evaluateChannels(
    [{ param: 'ParamA', property: 'rotation', inputRange: [0, 1], outputRange: [0, 12] }],
    { ParamA: 1 },
    { ParamA: 0 }
  );
  assert.ok(Math.abs(large.rotation - 12 * DEG) < 1e-9, `expected ${12 * DEG} rad, got ${large.rotation}`);

  const emptyUnit = evaluateChannels(
    [{ param: 'ParamA', property: 'rotation', unit: '   ', inputRange: [0, 1], outputRange: [0, 1.2] }],
    { ParamA: 1 },
    { ParamA: 0 }
  );
  assert.ok(Math.abs(emptyUnit.rotation - 1.2) < 1e-9, `expected legacy 1.2 rad, got ${emptyUnit.rotation}`);
});

test('inheritPerspective: child bone inherits parent yaw/pitch and exact same region', () => {
  const bones = [
    {
      id: 'torso',
      parentId: null,
      pivot: { x: 100, y: 300 },
      bindings: [
        { param: 'ParamAngleX', property: 'perspectiveX', inputRange: [-30, 30], outputRange: [-30, 30] },
        { param: 'ParamAngleY', property: 'perspectiveY', inputRange: [-30, 30], outputRange: [-30, 30] },
      ],
    },
    {
      id: 'arm_l',
      parentId: 'torso',
      inheritPerspective: true,
      pivot: { x: 60, y: 320 },
      bindings: [],
    },
    {
      id: 'arm_r',
      parentId: 'torso',
      pivot: { x: 140, y: 320 },
      bindings: [],
    },
  ];
  const values = { ParamAngleX: 30, ParamAngleY: -30 };
  const defaults = { ParamAngleX: 0, ParamAngleY: 0 };
  const states = evaluateBones(bones, values, defaults);

  const torso = states.get('torso');
  const armL = states.get('arm_l');
  const armR = states.get('arm_r');

  assert.ok(Math.abs(torso.channels.yaw - 30 * DEG) < 1e-9);
  assert.ok(Math.abs(torso.channels.pitch - (-30 * DEG)) < 1e-9);
  assert.ok(Math.abs(armL.channels.yaw - torso.channels.yaw) < 1e-9);
  assert.ok(Math.abs(armL.channels.pitch - torso.channels.pitch) < 1e-9);
  // Without inheritPerspective, child must keep null channels (legacy behavior unchanged).
  assert.equal(armR.channels.yaw, null);
  assert.equal(armR.channels.pitch, null);

  // boneRegions: child inherits the exact parent region when inheritPerspective is true.
  const layers = [
    { id: 'torso_base', boneId: 'torso', bbox: { x: 50, y: 200, width: 200, height: 180 }, pivot: { x: 150, y: 300 } },
    { id: 'arm_l_sleeve', boneId: 'arm_l', bbox: { x: 0, y: 220, width: 80, height: 160 }, pivot: { x: 40, y: 300 } },
    { id: 'arm_r_sleeve', boneId: 'arm_r', bbox: { x: 220, y: 220, width: 80, height: 160 }, pivot: { x: 260, y: 300 } },
  ];
  const regions = boneRegions(layers, bones);
  assert.deepEqual(regions.get('arm_l'), regions.get('torso'));
  assert.ok(regions.get('arm_r') && regions.get('arm_r').x !== regions.get('torso').x);

  // deformLayer 3D projection at a seam point shared by parent & child matches exactly when
  // the child uses inherited channels + inherited region.
  const torsoLayer = layers[0];
  const armLayer = { ...layers[1], bbox: layers[0].bbox, pivot: layers[0].pivot };
  const rest = new Float32Array([100, 300, 120, 340, 80, 280, 150, 260]);
  const parentOut = new Float32Array(rest.length);
  const childOut = new Float32Array(rest.length);
  deformLayer(
    { layer: torsoLayer, depth: 0.2, channels: { ...parentOutChannels(torso), yaw: null, pitch: null }, bone: torso, region: regions.get('torso') },
    rest,
    parentOut
  );
  deformLayer(
    { layer: armLayer, depth: 0.2, channels: { ...parentOutChannels(armL), yaw: null, pitch: null }, bone: armL, region: regions.get('arm_l') },
    rest,
    childOut
  );
  for (let i = 0; i < rest.length; i++) {
    assert.ok(
      Math.abs(parentOut[i] - childOut[i]) < 1e-5,
      `seam vertex ${i}: parent=${parentOut[i]} child=${childOut[i]}`
    );
  }
});

function parentOutChannels(state) {
  return {
    tx: 0,
    ty: 0,
    rotation: 0,
    scaleX: 1,
    scaleY: 1,
    skewX: 0,
    skewY: 0,
    opacity: null,
    yaw: state.channels.yaw,
    pitch: state.channels.pitch,
    breathe: null,
    sway: 0,
    squash: 1,
    arc: 0,
    punch: 0,
  };
}

test('inheritPerspective: explicit child bindings and explicit region override inherited values', () => {
  const bones = [
    {
      id: 'torso',
      parentId: null,
      pivot: { x: 100, y: 300 },
      bindings: [
        { param: 'ParamAngleX', property: 'perspectiveX', inputRange: [-30, 30], outputRange: [-30, 30] },
        { param: 'ParamAngleY', property: 'perspectiveY', inputRange: [-30, 30], outputRange: [-30, 30] },
      ],
    },
    {
      id: 'arm_l',
      parentId: 'torso',
      inheritPerspective: true,
      region: { x: 10, y: 20, width: 44, height: 55 },
      pivot: { x: 60, y: 320 },
      bindings: [
        { param: 'ParamAngleY', property: 'perspectiveY', inputRange: [-30, 30], outputRange: [-15, 15] },
      ],
    },
  ];
  const states = evaluateBones(
    bones,
    { ParamAngleX: 30, ParamAngleY: 30 },
    { ParamAngleX: 0, ParamAngleY: 0 }
  );
  const torso = states.get('torso');
  const armL = states.get('arm_l');
  // yaw inherited (no own binding), pitch stays explicit own binding.
  assert.ok(Math.abs(armL.channels.yaw - torso.channels.yaw) < 1e-9);
  assert.ok(Math.abs(armL.channels.pitch - 15 * DEG) < 1e-9);
  assert.notEqual(armL.channels.pitch, torso.channels.pitch);

  const layers = [
    { id: 'torso_base', boneId: 'torso', bbox: { x: 50, y: 200, width: 200, height: 180 } },
    { id: 'arm_l_sleeve', boneId: 'arm_l', bbox: { x: 0, y: 220, width: 80, height: 160 } },
  ];
  const regions = boneRegions(layers, bones);
  assert.deepEqual(regions.get('arm_l'), { x: 10, y: 20, width: 44, height: 55 });
});

test('inheritPerspective: cyclic parentId chain terminates and falls back to own layer bbox', () => {
  const bones = [
    { id: 'a', parentId: 'b', inheritPerspective: true, pivot: { x: 0, y: 0 }, bindings: [] },
    { id: 'b', parentId: 'a', inheritPerspective: true, pivot: { x: 0, y: 0 }, bindings: [] },
  ];
  const states = evaluateBones(bones, {}, {});
  assert.equal(states.get('a').channels.yaw, null);
  assert.equal(states.get('b').channels.yaw, null);

  const layers = [
    { id: 'layer_a', boneId: 'a', bbox: { x: 5, y: 6, width: 20, height: 30 } },
    { id: 'layer_b', boneId: 'b', bbox: { x: 40, y: 50, width: 10, height: 10 } },
  ];
  const regions = boneRegions(layers, bones);
  assert.deepEqual(regions.get('a'), { x: 5, y: 6, width: 20, height: 30 });
  assert.deepEqual(regions.get('b'), { x: 40, y: 50, width: 10, height: 10 });
});

function makeHeadMorphData() {
  // 2x2 grid => (2+1)*(2+1)*2 = 18 floats per flow, uniform displacement (4, 2) px.
  const flow = [];
  for (let i = 0; i < 9; i++) flow.push(4, 2);
  return {
    boneId: 'head',
    bbox: { x: 100, y: 100, width: 200, height: 160 },
    meshGrid: [2, 2],
    views: {
      right: { fwdFlow: flow, revFlow: flow.slice() },
      left: { fwdFlow: flow.map(v => v * -1), revFlow: flow.slice() },
      up: { fwdFlow: flow.map(v => v * 0.5), revFlow: flow.slice() },
      down: { fwdFlow: flow.map(v => v * -0.5), revFlow: flow.slice() },
    },
    bakedLayers: [],
    overlayLayers: [],
  };
}

test('MultiViewHeadMorph.sampleFlowDisplacement: inside bbox is exact bilinear flow', () => {
  const morph = new MultiViewHeadMorph(makeHeadMorphData());
  // alpha=0 before update -> zero displacement
  assert.deepEqual(morph.sampleFlowDisplacement(150, 140), { dx: 0, dy: 0 });

  // angleX=30, angleY=0 -> wH=1 (horizontal='right'), wV=0
  morph.update(30, 0, IDENTITY, true);
  assert.ok(morph.alpha > 0.99);
  assert.equal(morph.horizontal, 'right');
  assert.equal(morph.wH, 1);

  const inside = morph.sampleFlowDisplacement(150, 140);
  assert.deepEqual(inside, { dx: 4, dy: 2 });

  const onEdge = morph.sampleFlowDisplacement(100, 100);
  assert.deepEqual(onEdge, { dx: 4, dy: 2 });
});

test('MultiViewHeadMorph.sampleFlowDisplacement: outside bbox smoothly tapers and is exactly zero past padding', () => {
  const morph = new MultiViewHeadMorph(makeHeadMorphData());
  morph.update(30, 0, IDENTITY, true);

  // Half-padding outside right edge (bbox right edge = 300): outDist = 28 => smoothstep(0,56,28)=0.5 => falloff=0.5
  const half = morph.sampleFlowDisplacement(300 + HEAD_MORPH_PADDING / 2, 150);
  assert.ok(Math.abs(half.dx - 2) < 1e-6, `expected dx=2 at half padding, got ${half.dx}`);
  assert.ok(Math.abs(half.dy - 1) < 1e-6, `expected dy=1 at half padding, got ${half.dy}`);

  // Diagonal outside corner: dxOut=28, dyOut=0? use (300, 260) -> outDist = 0? bbox bottom=260.
  // Point (300+21, 260+28) => outDist = hypot(21,28) = 35 => falloff < 0.5
  const diag = morph.sampleFlowDisplacement(300 + 21, 260 + 28);
  assert.ok(diag.dx > 0 && diag.dx < 2, `expected attenuated diagonal falloff, got ${diag.dx}`);

  // At exactly padding distance => zero.
  const atPad = morph.sampleFlowDisplacement(300 + HEAD_MORPH_PADDING, 150);
  assert.deepEqual(atPad, { dx: 0, dy: 0 });

  // Far outside => zero.
  const far = morph.sampleFlowDisplacement(300 + HEAD_MORPH_PADDING * 2, 150);
  assert.deepEqual(far, { dx: 0, dy: 0 });

  // Above bbox (y < 100) by 14px => outDist=14, smoothstep(0,56,14): t=0.25 => 3*0.0625-2*0.015625=0.15625 => falloff=0.84375
  const top = morph.sampleFlowDisplacement(150, 100 - HEAD_MORPH_PADDING / 4);
  const expectedFalloff = 1 - (3 * 0.25 * 0.25 - 2 * 0.25 * 0.25 * 0.25);
  assert.ok(Math.abs(top.dx - 4 * expectedFalloff) < 1e-6, `top.dx=${top.dx} expected=${4 * expectedFalloff}`);
  assert.ok(Math.abs(top.dy - 2 * expectedFalloff) < 1e-6);
});
