import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import * as THREE from '../public/vendor/three.module.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, '..');

// Dynamically load transform-gizmo-3d math helpers by rewriting bare 'three' specifier to local vendor module
async function loadGizmoModule() {
  const src = await fs.readFile(path.join(REPO_ROOT, 'public', 'transform-gizmo-3d.mjs'), 'utf8');
  const vendorUrl = new URL('../public/vendor/three.module.js', import.meta.url).href;
  const rewritten = src.replace(/from\s+['"]three['"]/g, `from ${JSON.stringify(vendorUrl)}`);
  const b64 = Buffer.from(rewritten, 'utf8').toString('base64');
  return import(`data:text/javascript;base64,${b64}`);
}

test('Unity Scene 3D Gizmo math: ray-axis projection, Blender/Three coordinate conversion, rotation & non-uniform scale', async () => {
  const gizmoMod = await loadGizmoModule();
  const {
    normalizePlacementScale,
    projectRayOntoAxis,
    threeDeltaToBlenderDelta,
    blenderPosToThreeVec,
    applyWorldAxisRotationToBlenderEuler,
    applyScaleHandleFactor,
  } = gizmoMod;

  // 1. Legacy scalar & Vec3 scale normalization
  assert.deepEqual(normalizePlacementScale(1.5), [1.5, 1.5, 1.5]);
  assert.deepEqual(normalizePlacementScale([1.2, 0.8, 2.0]), [1.2, 0.8, 2.0]);
  assert.deepEqual(normalizePlacementScale(0), [0.02, 0.02, 0.02]);

  // 2. Ray-axis projection along +X world axis
  const t = projectRayOntoAxis(
    new THREE.Vector3(0.75, 0, 5),
    new THREE.Vector3(0, 0, -1),
    new THREE.Vector3(0, 0, 0),
    new THREE.Vector3(1, 0, 0)
  );
  assert.ok(Math.abs(t - 0.75) < 1e-6);

  // 3. Blender Z-up <-> Three Y-up round-trip
  const bPos = [0.25, -0.4, 1.15];
  const tPos = blenderPosToThreeVec(bPos);
  assert.deepEqual([tPos.x, tPos.y, tPos.z], [0.25, 1.15, 0.4]);
  const [dbx, dby, dbz] = threeDeltaToBlenderDelta(0.1, 0.2, 0.3);
  assert.deepEqual([dbx, dby, dbz], [0.1, -0.3, 0.2]);

  // 4. World-space Y (up) 90 deg rotation maps to Blender +90 deg Z yaw
  const rotAfterYaw = applyWorldAxisRotationToBlenderEuler([0, 0, 0], new THREE.Vector3(0, 1, 0), Math.PI / 2);
  assert.ok(Math.abs(rotAfterYaw[0]) < 0.05);
  assert.ok(Math.abs(rotAfterYaw[1]) < 0.05);
  assert.ok(Math.abs(rotAfterYaw[2] - 90) < 0.05);

  // 5. Per-axis and center uniform scale handle mapping (Three Y -> Blender Z height, Three Z -> Blender Y depth)
  assert.deepEqual(applyScaleHandleFactor([1, 1, 1], 'xyz', 1.5, false), [1.5, 1.5, 1.5]);
  assert.deepEqual(applyScaleHandleFactor([1, 1, 1], 'x', 2.0, false), [2, 1, 1]);
  assert.deepEqual(applyScaleHandleFactor([1, 1, 1], 'y', 1.5, false), [1, 1, 1.5]);
  assert.deepEqual(applyScaleHandleFactor([1, 1, 1], 'z', 0.5, false), [1, 0.5, 1]);
  assert.deepEqual(applyScaleHandleFactor([1, 1, 1], 'x', 1.25, true), [1.25, 1.25, 1.25]);
});

test('Merge Model viewport UI removes all transform range sliders and exposes Unity W/E/R gizmo toolbar', async () => {
  const html = await fs.readFile(path.join(REPO_ROOT, 'public', 'index.html'), 'utf8');
  const cardStart = html.indexOf('id="vpTransformCard"');
  const cardEnd = html.indexOf('vp-export-card', cardStart);
  assert.ok(cardStart > 0 && cardEnd > cardStart);
  const cardHtml = html.slice(cardStart, cardEnd);
  assert.equal(cardHtml.includes('type="range"'), false, 'Transform card must not contain range sliders');
  assert.ok(cardHtml.includes('id="tfPosXNum"') && cardHtml.includes('id="tfScaleXNum"') && cardHtml.includes('id="vpUniformScaleBtn"'));
  assert.ok(html.includes('data-gizmo="translate"') && html.includes('data-gizmo="rotate"') && html.includes('data-gizmo="scale"'));
});
