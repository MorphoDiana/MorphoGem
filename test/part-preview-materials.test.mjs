import test from 'node:test';
import assert from 'node:assert/strict';
import * as THREE from '../public/vendor/three.module.js';
import {clonePreviewModel, enhancePreviewTextures, previewCacheKey, previewProxyKey, withPreviewTextures} from '../public/preview-materials.mjs';
import {computePreviewCacheKey, sha256Hex} from '../server/server-blender.mjs';

test('preview requests match Blender texture-aware proxy keys; missing metadata falls back to the FBX', async () => {
  const mesh = 'a'.repeat(64);
  const textures = [{name: '肤色.png', data: Buffer.of(10)}, {name: 'Normal.png', data: Buffer.of(200)}];
  const resources = textures.map(t => ({path: `textures/${t.name}`, sha256: sha256Hex(t.data)})).reverse();
  assert.equal(await previewProxyKey({sha256: mesh, resources}), computePreviewCacheKey(mesh, textures));
  assert.equal(await previewProxyKey({sha256: mesh}), mesh);
  delete resources[0].sha256;
  assert.equal(await previewProxyKey({sha256: mesh, resources}), null);
});

test('Three serializes userData materials but fresh and cached previews restore live materials', () => {
  const original = new THREE.MeshPhongMaterial({color: 0x884422});
  const mesh = new THREE.Mesh(new THREE.BoxGeometry(), original);
  mesh.userData.__origMat = original;
  assert.equal(mesh.clone().userData.__origMat.isMaterial, undefined);
  delete mesh.userData.__origMat;
  const template = new THREE.Group().add(mesh);
  const clay = new THREE.MeshStandardMaterial();
  for (const initial of ['textured', 'clay']) {
    const preview = clonePreviewModel(template);
    const instance = preview.obj.children[0];
    preview.apply(initial, false, clay);
    assert.equal(instance.material, initial === 'clay' ? clay : original);
    preview.apply('clay', false, clay);
    assert.equal(instance.material, clay);
    preview.apply('textured', false, clay);
    assert.equal(instance.material, original);
    assert.equal(mesh.material, original);
    assert.deepEqual(mesh.userData, {});
    preview.dispose();
  }
});

test('albedo uses untinted texture or fallback color per slot; clone owns only derived materials', () => {
  const texture = new THREE.Texture();
  texture.colorSpace = THREE.SRGBColorSpace;
  const mapped = new THREE.MeshStandardMaterial({map: texture, color: 0x223344, side: THREE.DoubleSide});
  const flat = new THREE.MeshPhongMaterial({color: 0x112233});
  const template = new THREE.Mesh(new THREE.BoxGeometry(), [mapped, flat, mapped]);
  const clay = new THREE.MeshStandardMaterial();
  const preview = clonePreviewModel(template);
  const original = preview.obj.material;
  preview.apply('albedo', false, clay);
  const [a, b, c] = preview.obj.material;
  assert.equal(a, c);
  assert.equal(a.map, texture);
  assert.equal(a.color.getHex(), 0xffffff);
  assert.equal(a.side, THREE.DoubleSide);
  assert.equal(b.map, null);
  assert.ok(b.color.equals(flat.color));
  for (const m of [a, b]) {
    assert.ok(m.isMeshBasicMaterial);
    assert.equal(m.toneMapped, false);
  }
  preview.apply('clay', false, clay);
  preview.apply('albedo', true, clay);
  assert.equal(preview.obj.material[0], a);
  assert.equal(a.wireframe, true);
  preview.apply('textured', true, clay);
  const [w1, w2] = preview.obj.material;
  assert.equal(w1.wireframe, true);
  assert.equal(mapped.wireframe, false);
  preview.apply('textured', false, clay);
  assert.equal(preview.obj.material, original);
  const disposed = [];
  for (const resource of [a, b, w1, w2, texture, template.geometry, mapped, flat, clay]) {
    resource.addEventListener('dispose', () => disposed.push(resource));
  }
  preview.dispose();
  preview.dispose();
  assert.deepEqual(disposed, [a, b, w1, w2]);
});

test('same mesh with a revised texture or filename has a separate cache entry', () => {
  const key = (sha256, filename = 'base.png', path = 'v1/base.png') => previewCacheKey({
    sha256: 'same-mesh', resources: [{sha256, filename, path}],
  }, 1);
  assert.notEqual(key('red'), key('blue'));
  assert.notEqual(key('red'), key('red', 'other.png'));
  assert.equal(key('red'), key('red', 'base.png', 'v2/base.png'));
  assert.notEqual(key(null), key(null, 'base.png', 'v2/base.png'));
});

test('FBX loading manager redraws on late image completion and releases blob URLs only after settling', async () => {
  const files = new Map([['v1/base.png', Uint8Array.of(1)]]);
  let renders = 0;
  let url;
  const manager = withPreviewTextures([{path: 'v1/base.png'}], files, () => renders++, manager => {
    url = manager.resolveURL('folder\\BASE.png');
    manager.itemStart(url);
    return manager;
  });
  assert.match(url, /^blob:/);
  assert.ok((await fetch(url)).ok);
  const before = renders;
  manager.itemEnd(url);
  assert.ok(renders > before);
  await assert.rejects(fetch(url));
});

test('enhancePreviewTextures enables clamped max anisotropy and trilinear filtering across material slots', () => {
  const albedo = new THREE.Texture();
  const normal = new THREE.Texture();
  const matA = new THREE.MeshStandardMaterial({map: albedo, normalMap: normal});
  const matB = new THREE.MeshStandardMaterial({map: albedo});
  const mesh = new THREE.Mesh(new THREE.BoxGeometry(), [matA, matB]);
  const root = new THREE.Group().add(mesh);
  const count = enhancePreviewTextures(root, 32);
  assert.equal(count, 2);
  for (const tex of [albedo, normal]) {
    assert.equal(tex.anisotropy, 16);
    assert.equal(tex.generateMipmaps, true);
    assert.equal(tex.minFilter, THREE.LinearMipmapLinearFilter);
    assert.equal(tex.magFilter, THREE.LinearFilter);
  }
});
