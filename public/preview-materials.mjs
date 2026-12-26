import * as THREE from './vendor/three.module.js';
import {sha256} from './mgem-project.mjs';

const TEXTURE_SLOTS = [
  'map', 'emissiveMap', 'normalMap', 'roughnessMap',
  'metalnessMap', 'aoMap', 'bumpMap', 'specularMap', 'alphaMap',
];

export function enhancePreviewTextures(root, maxAnisotropy = 8) {
  if (!root || typeof root.traverse !== 'function') return 0;
  const aniso = Math.max(1, Math.min(16, Math.floor(Number(maxAnisotropy) || 1)));
  const seen = new Set();
  root.traverse(obj => {
    if (!obj?.isMesh || !obj.material) return;
    const mats = Array.isArray(obj.material) ? obj.material : [obj.material];
    for (const mat of mats) {
      if (!mat) continue;
      for (const slot of TEXTURE_SLOTS) {
        const tex = mat[slot];
        if (!tex || !tex.isTexture || seen.has(tex)) continue;
        seen.add(tex);
        if ((tex.anisotropy || 1) < aniso) tex.anisotropy = aniso;
        tex.generateMipmaps = true;
        tex.minFilter = THREE.LinearMipmapLinearFilter;
        tex.magFilter = THREE.LinearFilter;
        tex.needsUpdate = true;
      }
    }
  });
  return seen.size;
}

function resourceName(resource) {
  return (resource.filename || resource.path).split(/[\\/]/).pop().toLowerCase();
}

// Match server-blender.computePreviewCacheKey using document metadata, not mesh bytes.
// Older projects may lack texture digests; never use a bare mesh proxy for those.
export async function previewProxyKey(candidate) {
  const base = candidate.sha256?.toLowerCase();
  if (!/^[0-9a-f]{64}$/.test(base)) return null;
  if (!candidate.resources?.length) return base;
  const parts = [];
  for (const resource of candidate.resources) {
    const name = (resource.filename || resource.path || '').split(/[\\/]/).pop();
    if (!name || !/^[0-9a-f]{64}$/i.test(resource.sha256)) return null;
    parts.push(`${name}:${resource.sha256.toLowerCase()}`);
  }
  return sha256(`${base}|${parts.sort().join('|')}`);
}

export function previewCacheKey(candidate, height) {
  return JSON.stringify([
    candidate.sha256 || [candidate.path, candidate.id], height,
    (candidate.resources || []).map(r => [resourceName(r), r.sha256 || r.path]),
  ]);
}

// FBXLoader.parse returns before its TextureLoader images finish. Keep URLs alive
// until all requests settle, even when parsing fails or starts no requests.
export function withPreviewTextures(resources, files, requestRender, parse) {
  const urls = new Map();
  const manager = new THREE.LoadingManager(() => {
    for (const url of urls.values()) URL.revokeObjectURL(url);
    urls.clear();
  }, requestRender);
  manager.setURLModifier(url => {
    const name = decodeURIComponent(url).split(/[\\/]/).pop().toLowerCase();
    return urls.get(name) || url;
  });
  manager.itemStart('parse');
  try {
    for (const resource of resources || []) {
      const bytes = files.get(resource.path);
      const name = resourceName(resource);
      if (!bytes || urls.has(name)) continue;
      const type = /\.jpe?g$/.test(name) ? 'image/jpeg' : name.endsWith('.webp') ? 'image/webp' : 'image/png';
      urls.set(name, URL.createObjectURL(new Blob([bytes], {type})));
    }
    return parse(manager);
  } finally {
    manager.itemEnd('parse');
  }
}

function albedoMaterial(source) {
  return new THREE.MeshBasicMaterial({
    map: source.map || null,
    color: source.map ? 0xffffff : source.color ?? 0xffffff,
    toneMapped: false,
    fog: false,
    side: source.side,
    transparent: source.transparent,
    opacity: source.opacity,
    alphaMap: source.alphaMap || null,
    alphaTest: source.alphaTest,
    depthWrite: source.depthWrite,
  });
}

// Object3D.copy JSON-serializes userData. Capture Mesh.copy's actual material
// references outside the graph; only the template owns textures and geometry.
export function clonePreviewModel(template) {
  const obj = template.clone(true);
  const originals = new Map();
  const albedos = new Map();
  const wires = new Map();
  obj.traverse(mesh => {
    if (mesh.isMesh) originals.set(mesh, mesh.material);
  });

  function apply(mode, wireframe, clay) {
    clay.wireframe = wireframe;
    function select(source) {
      if (!source) return source;
      if (mode === 'albedo') {
        if (!albedos.has(source)) albedos.set(source, albedoMaterial(source));
        const material = albedos.get(source);
        material.wireframe = wireframe;
        return material;
      }
      if (!wireframe || !('wireframe' in source)) return source;
      if (!wires.has(source)) {
        const material = source.clone();
        material.wireframe = true;
        wires.set(source, material);
      }
      return wires.get(source);
    }
    for (const [mesh, original] of originals) {
      if (mode === 'clay' || !original) mesh.material = clay;
      else if (mode === 'textured' && !wireframe) mesh.material = original;
      else mesh.material = Array.isArray(original) ? original.map(select) : select(original);
    }
  }

  function dispose() {
    for (const materials of [albedos, wires]) {
      for (const material of materials.values()) material.dispose();
      materials.clear();
    }
    originals.clear();
  }
  return {obj, apply, dispose};
}
