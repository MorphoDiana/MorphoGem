// MorphoGem Clean-Room Three.js 3D Multi-Part Assembly & Proportion Viewport (100% Original MIT)
import * as THREE from 'three';
import {OrbitControls} from './vendor/OrbitControls.js';
import {GLTFLoader} from './vendor/GLTFLoader.js';
import {FBXLoader} from './vendor/FBXLoader.js';
import {
  ensureNodeGraph,
  ensureGraphProportionSpec,
  connectedAssemblyMeshes,
  connectedAssemblyGuide,
  confirmClayAssemblyAndAdvanceToColoring,
  shouldUseClayAssemblyStage,
  resolveGraphHeadBodyRatio,
  defaultPlacementForPartName,
  defaultHeightForPartName,
} from './node-graph.mjs';
import {tr} from './i18n.mjs';
import {mountStudioLight} from './studio-light.mjs';
import {enhancePreviewTextures, previewCacheKey, previewProxyKey} from './preview-materials.mjs';
import {
  WorldTransformGizmo,
  normalizePlacementScale,
  blenderPosToThreeVec,
} from './transform-gizmo-3d.mjs';

function packPlacementScale(vec3) {
  const [sx, sy, sz] = normalizePlacementScale(vec3);
  if (Math.abs(sx - sy) < 1e-4 && Math.abs(sy - sz) < 1e-4) {
    return Number(sx.toFixed(4));
  }
  return [Number(sx.toFixed(4)), Number(sy.toFixed(4)), Number(sz.toFixed(4))];
}

// Basis conversion between Blender Z-up (x, y, z) and Three.js Y-up (x, z, -y)
// v_three = B_TO_T * v_blender
const B_TO_T = new THREE.Matrix4().set(
  1, 0,  0, 0,
  0, 0,  1, 0,
  0, -1, 0, 0,
  0, 0,  0, 1
);
const T_TO_B = B_TO_T.clone().invert();

export function initViewport3D(hooks) {
  const stageWrap = document.querySelector('#vpCanvasWrap');
  const emptyOverlay = document.querySelector('#vpEmptyOverlay');
  const heightBadge = document.querySelector('#vpTotalHeightBadge');
  const partsListEl = document.querySelector('#vpPartsList');
  const partCountBadge = document.querySelector('#vpPartCountBadge');
  const selectedPartTitle = document.querySelector('#vpSelectedPartTitle');
  const targetHeightInput = document.querySelector('#vpTargetHeightInput');
  const headBodyRatioInput = document.querySelector('#vpHeadBodyRatioInput');
  const matModeSelect = document.querySelector('#vpMaterialModeSelect');

  const renderer = new THREE.WebGLRenderer({antialias: true, alpha: true});
  renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, 2));
  renderer.outputColorSpace = THREE.SRGBColorSpace;
  renderer.toneMapping = THREE.ACESFilmicToneMapping;
  renderer.toneMappingExposure = 1.08;
  stageWrap.prepend(renderer.domElement);

  const scene = new THREE.Scene();

  // Balanced neutral studio lighting for clear silhouette & albedo inspection
  const hemiLight = new THREE.HemisphereLight(0xffffff, 0x334155, 1.35);
  hemiLight.position.set(0, 4, 0);
  scene.add(hemiLight);

  const keyLight = new THREE.DirectionalLight(0xffffff, 1.15);
  keyLight.position.set(2.2, 3.6, 3.4);
  scene.add(keyLight);

  const backFill = new THREE.DirectionalLight(0x93c5fd, 0.55);
  backFill.position.set(-2.2, 2.2, -3.0);
  scene.add(backFill);
  const lightHost = document.createElement('div');
  lightHost.id = 'vpLight';
  stageWrap.querySelector('.vp-camera-bar').append(lightHost);
  mountStudioLight(lightHost, renderer.domElement, keyLight, backFill);

  // Metric floor grid (2.4m × 2.4m, 10cm subdivisions)
  const grid = new THREE.GridHelper(2.4, 24, 0x38bdf8, 0x1e293b);
  grid.position.y = 0;
  scene.add(grid);

  // Perspective + Orthographic Cameras
  const perspCam = new THREE.PerspectiveCamera(36, 1, 0.02, 60);
  perspCam.position.set(0, 1.05, 3.2);

  const orthoCam = new THREE.OrthographicCamera(-1.2, 1.2, 1.2, -1.2, 0.01, 60);
  orthoCam.position.set(0, 0.9, 5);

  let activeCam = perspCam;
  let activeCamMode = 'orbit';

  const controls = new OrbitControls(perspCam, renderer.domElement);
  controls.target.set(0, 0.85, 0);
  controls.enableDamping = true;
  controls.dampingFactor = 0.08;

  const assemblyRoot = new THREE.Group();
  scene.add(assemblyRoot);

  // Reference Balance Guide Planes (Front & Right Side)
  const guideGroup = new THREE.Group();
  scene.add(guideGroup);
  let showGuides = true;
  let showWireframe = false;
  let vpShadingMode = 'textured'; // 'textured' | 'clay' | 'part_clay'

  // Pre-allocated shared Clay & Part-ID Clay materials (< 0.1ms zero-clone shading swap)
  const VP_CLAY_MAT = new THREE.MeshStandardMaterial({
    color: 0xd8dadf,
    roughness: 0.56,
    metalness: 0.06,
    side: THREE.DoubleSide,
  });
  const VP_PART_CLAY_MATS = [
    0x93c5fd, 0xfca5a5, 0x86efac, 0xfcd34d, 0xc4b5fd, 0x67e8f9, 0xfdba74, 0xf9a8d4,
  ].map(hex => new THREE.MeshStandardMaterial({
    color: hex,
    roughness: 0.54,
    metalness: 0.05,
    side: THREE.DoubleSide,
  }));

  const clayAsmBanner = document.querySelector('#vpClayAssemblyBanner');
  const clayAsmDesc = document.querySelector('#vpClayAssemblyDesc');
  const confirmClayAsmBtn = document.querySelector('#vpConfirmClayAssemblyBtn');

  // Selection bounding box helper (O(1) 8-corner Box3Helper — never re-scans millions of vertices!)
  const selectionWorldBox = new THREE.Box3();
  const selectionBox = new THREE.Box3Helper(selectionWorldBox, 0x60a5fa);
  selectionBox.visible = false;
  scene.add(selectionBox);

  let uniformScaleLock = true;
  const gizmo = new WorldTransformGizmo({
    scene,
    domElement: renderer.domElement,
    getCamera: () => activeCam,
    orbitControls: controls,
    onTransformLive: nextPl => {
      if (!selectedMeshNodeId || !partGroups.has(selectedMeshNodeId)) return;
      const {project} = hooks.get();
      project.placements ??= {};
      project.placements[selectedMeshNodeId] = {
        position: [...nextPl.position],
        rotation: [...nextPl.rotation],
        scale: packPlacementScale(nextPl.scale),
      };
      applyPlacementToScenePart(selectedMeshNodeId);
      syncTransformInputsFromSelected();
    },
    onTransformCommit: () => {
      hooks.changed();
    },
    onTransformCancel: startPl => {
      if (!selectedMeshNodeId || !partGroups.has(selectedMeshNodeId)) return;
      const {project} = hooks.get();
      project.placements ??= {};
      project.placements[selectedMeshNodeId] = {
        position: [...startPl.position],
        rotation: [...startPl.rotation],
        scale: packPlacementScale(startPl.scale),
      };
      applyPlacementToScenePart(selectedMeshNodeId);
      syncTransformInputsFromSelected();
    },
    onModeChange: mode => {
      for (const btn of stageWrap.querySelectorAll('.vp-cam-btn[data-gizmo]')) {
        btn.classList.toggle('active', btn.dataset.gizmo === mode);
      }
    },
  });
  gizmo.setUniformScaleLock(uniformScaleLock);

  const gltfLoader = new GLTFLoader();
  const fbxLoader = new FBXLoader();

  // A texture revision can change the rendered model without changing FBX bytes.
  const modelCache = new Map(); // mesh + textures + height -> { template, localBox }
  const partGroups = new Map(); // meshNodeId -> { outerGroup, localBox, label, hidden, candidate }
  const _scratchPartBox = new THREE.Box3();
  let selectedMeshNodeId = null;
  let guideUrls = [];
  let guidePlanes = {front: null, back: null, right: null, left: null};

  function syncGuideVisibilityForCamera() {
    guideGroup.visible = showGuides;
    const {front, back, right, left} = guidePlanes;
    if (activeCamMode === 'front') {
      if (front) front.visible = true;
      if (back) back.visible = false;
      if (right) right.visible = false;
      if (left) left.visible = false;
    } else if (activeCamMode === 'back') {
      if (front) front.visible = !back;
      if (back) back.visible = true;
      if (right) right.visible = false;
      if (left) left.visible = false;
    } else if (activeCamMode === 'right') {
      if (front) front.visible = false;
      if (back) back.visible = false;
      if (right) right.visible = true;
      if (left) left.visible = false;
    } else if (activeCamMode === 'left') {
      if (front) front.visible = false;
      if (back) back.visible = false;
      if (right) right.visible = false;
      if (left) left.visible = true;
    } else {
      // Orbit / Top: show Front (-Z) and Right (+X backdrop facing -X) reference planes
      if (front) front.visible = true;
      if (back) back.visible = false;
      if (right) right.visible = true;
      if (left) left.visible = false;
    }
  }

  let viewportActive = document.body.classList.contains('viewport-3d-active');
  let desktopTabHidden = false;
  let contextLost = false;
  let animateRafId = 0;

  function resizeViewport() {
    if (contextLost) return;
    const rect = stageWrap.getBoundingClientRect();
    if (rect.width < 10 || rect.height < 10) return;
    const w = Math.max(120, rect.width);
    const h = Math.max(120, rect.height);
    renderer.setSize(w, h, false);
    const aspect = w / h;
    perspCam.aspect = aspect;
    perspCam.updateProjectionMatrix();

    const halfH = 1.15;
    orthoCam.left = -halfH * aspect;
    orthoCam.right = halfH * aspect;
    orthoCam.top = halfH;
    orthoCam.bottom = -halfH;
    orthoCam.updateProjectionMatrix();
  }

  const ro = new ResizeObserver(() => {
    if (viewportActive && !desktopTabHidden) resizeViewport();
  });
  ro.observe(stageWrap);

  function computeBlenderPlacementMatrixThree(placement) {
    const [px, py, pz] = placement?.position || [0, 0, 0];
    const [rx, ry, rz] = placement?.rotation || [0, 0, 0];
    const [sx, sy, sz] = normalizePlacementScale(placement?.scale);

    // Exact match to Blender: Translation(px, py, pz) @ Euler(rx, ry, rz, 'XYZ') @ Scale(sx, sy, sz)
    const mTrans = new THREE.Matrix4().makeTranslation(px, py, pz);
    const mRot = new THREE.Matrix4().makeRotationFromEuler(
      new THREE.Euler(
        THREE.MathUtils.degToRad(rx),
        THREE.MathUtils.degToRad(ry),
        THREE.MathUtils.degToRad(rz),
        'XYZ'
      )
    );
    const mScale = new THREE.Matrix4().makeScale(sx, sy, sz);
    const mBlender = mTrans.multiply(mRot).multiply(mScale);
    return B_TO_T.clone().multiply(mBlender).multiply(T_TO_B);
  }

  function applyShadingToPartObj(rootObj, partIndex = 0) {
    VP_CLAY_MAT.wireframe = showWireframe;
    const partMat = VP_PART_CLAY_MATS[partIndex % VP_PART_CLAY_MATS.length];
    partMat.wireframe = showWireframe;
    rootObj.traverse(obj => {
      if (!obj.isMesh) return;
      if (!obj.userData.__origMat && obj.material) {
        obj.userData.__origMat = obj.material;
      }
      if (vpShadingMode === 'clay') {
        obj.material = VP_CLAY_MAT;
      } else if (vpShadingMode === 'part_clay') {
        obj.material = partMat;
      } else if (obj.userData.__origMat) {
        obj.material = obj.userData.__origMat;
        const mats = Array.isArray(obj.material) ? obj.material : [obj.material];
        for (const m of mats) {
          if (m && 'wireframe' in m) m.wireframe = showWireframe;
        }
      }
    });
  }

  function applyWireframeState(rootObj, partIndex = 0) {
    applyShadingToPartObj(rootObj, partIndex);
  }

  function syncClayAssemblyBannerUI() {
    if (!clayAsmBanner) return;
    const {project} = hooks.get();
    const g = ensureNodeGraph(project);
    const bms = g.nodes.filter(n => n.type === 'blender_model');
    const clayAsmNode = g.nodes.find(n => n.type === 'clay_assembly') || null;
    const pendingClayFit = bms.filter(
      bm => shouldUseClayAssemblyStage(g, bm) && !bm.data?.completedStages?.clay_assembly
    );
    const inClayStage = bms.some(bm => bm.params?.stage === 'clay_assembly') || Boolean(clayAsmNode && !clayAsmNode.data?.confirmed);
    const shouldShow = Boolean(
      bms.length > 0 && (inClayStage || pendingClayFit.length > 0 || vpShadingMode !== 'textured')
    );
    clayAsmBanner.hidden = !shouldShow;
    if (!shouldShow) return;
    const readyCount = bms.filter(bm => Array.isArray(bm.data?.candidates) && bm.data.candidates.length > 0).length;
    if (clayAsmDesc) {
      clayAsmDesc.textContent = tr(
        `已就绪 ${readyCount}/${bms.length} 个独立白模部件（保持独立分件不合并）。调整好比例与位置确认无穿模后，点击下方即可全部进入「3.分件上色」。`,
        `${readyCount}/${bms.length} separate clay parts ready (parts stay independent). Adjust fit & proportions, then confirm to advance all to Stage 3 Per-Part Coloring.`
      );
    }
    if (confirmClayAsmBtn) {
      const allDone = pendingClayFit.length === 0 && Boolean(!clayAsmNode || clayAsmNode.data?.confirmed);
      confirmClayAsmBtn.textContent = allDone
        ? tr('✓ 白模拼接已确认（各部件已进入分件上色）', '✓ Clay Assembly Confirmed (Per-Part Coloring Unlocked)')
        : tr('✓ 确认白模拼接 · 进入分件上色', '✓ Confirm Clay Fit → Per-Part Coloring');
    }
  }

  function setShadingMode(mode) {
    vpShadingMode = (mode === 'clay' || mode === 'part_clay') ? mode : 'textured';
    for (const btn of stageWrap.querySelectorAll('.vp-cam-btn[data-vp-shade]')) {
      btn.classList.toggle('active', btn.dataset.vpShade === vpShadingMode);
    }
    let idx = 0;
    for (const info of partGroups.values()) {
      applyShadingToPartObj(info.outerGroup, idx++);
    }
    syncClayAssemblyBannerUI();
  }

  async function loadCandidateObject3D(cand, partLabel, filesMap) {
    const cacheKey = previewCacheKey(cand, cand.normalization?.height || defaultHeightForPartName(partLabel));
    if (modelCache.has(cacheKey)) {
      const cached = modelCache.get(cacheKey);
      return {obj: cached.template.clone(true), localBox: cached.localBox.clone()};
    }

    let rawObj = null;

    // 1. Try fast GLB proxy if server generated one
    try {
      const key = await previewProxyKey(cand);
      const res = key && await fetch(`/api/preview-glb/${key}.glb`);
      if (res?.ok) {
        const buf = await res.arrayBuffer();
        const gltf = await gltfLoader.parseAsync(buf, '');
        rawObj = gltf.scene;
      }
    } catch {
      // fallback to direct FBX load
    }

    // 2. Direct Three.js FBXLoader from in-memory .mgem `filesMap` (works even without Blender!)
    if (!rawObj) {
      const fbxBytes = filesMap.get(cand.path);
      if (!fbxBytes) throw Error(`Missing FBX bytes for ${cand.path}`);
      const texBlobUrls = new Map();
      for (const r of cand.resources || []) {
        const rBytes = filesMap.get(r.path);
        if (rBytes) {
          const ext = r.path.split('.').pop()?.toLowerCase();
          const mime = ext === 'jpg' || ext === 'jpeg' ? 'image/jpeg' : ext === 'webp' ? 'image/webp' : 'image/png';
          const url = URL.createObjectURL(new Blob([rBytes], {type: mime}));
          texBlobUrls.set(r.path.split('/').pop().toLowerCase(), url);
        }
      }
      const manager = new THREE.LoadingManager();
      manager.setURLModifier(url => {
        const base = decodeURIComponent(url).replace(/\\/g, '/').split('/').pop().toLowerCase();
        return texBlobUrls.get(base) || url;
      });
      const loader = new FBXLoader(manager);
      const ab = fbxBytes.buffer.slice(fbxBytes.byteOffset, fbxBytes.byteOffset + fbxBytes.byteLength);
      rawObj = loader.parse(ab, '');
      setTimeout(() => {
        for (const u of texBlobUrls.values()) URL.revokeObjectURL(u);
      }, 8000);
    }

    // Normalize into centered part space matching `cand.normalization`
    const normWrapper = new THREE.Group();
    const norm = cand.normalization;
    if (norm && !norm.autoFit && Array.isArray(norm.offset)) {
      rawObj.scale.setScalar(Number(norm.scale) || 1);
      rawObj.position.set(norm.offset[0] || 0, norm.offset[1] || 0, norm.offset[2] || 0);
    } else {
      const box = new THREE.Box3().setFromObject(rawObj);
      const size = box.getSize(new THREE.Vector3());
      const center = box.getCenter(new THREE.Vector3());
      const targetH = norm?.height || defaultHeightForPartName(partLabel);
      const sc = size.y > 1e-5 ? targetH / size.y : 1;
      rawObj.scale.setScalar(sc);
      rawObj.position.set(-center.x * sc, -center.y * sc, -center.z * sc);
      cand.normalization = {
        scale: sc,
        offset: [-center.x * sc, -center.y * sc, -center.z * sc],
        height: targetH,
      };
    }
    normWrapper.add(rawObj);
    normWrapper.updateMatrixWorld(true);
    enhancePreviewTextures(normWrapper, renderer.capabilities?.getMaxAnisotropy?.() || 8);
    const localBox = new THREE.Box3().setFromObject(normWrapper);
    modelCache.set(cacheKey, {template: normWrapper, localBox});
    return {obj: normWrapper.clone(true), localBox: localBox.clone()};
  }

  function computeItemWorldBox(item, outBox) {
    if (!item?.localBox || item.localBox.isEmpty()) return outBox.makeEmpty();
    return outBox.copy(item.localBox).applyMatrix4(item.outerGroup.matrixWorld);
  }

  function updateTotalHeightMetric() {
    if (!partGroups.size) {
      heightBadge.textContent = tr('当前总高: -- m', 'Total Height: -- m');
      return null;
    }
    const box = new THREE.Box3();
    let hasVisible = false;
    for (const item of partGroups.values()) {
      if (!item.hidden) {
        computeItemWorldBox(item, _scratchPartBox);
        if (!_scratchPartBox.isEmpty()) {
          box.union(_scratchPartBox);
          hasVisible = true;
        }
      }
    }
    if (!hasVisible || box.isEmpty()) {
      heightBadge.textContent = tr('当前总高: -- m', 'Total Height: -- m');
      return null;
    }
    const h = Math.max(0, box.max.y - box.min.y);
    heightBadge.textContent = tr(
      `当前总高: ${h.toFixed(3)} m (底 ${box.min.y.toFixed(2)}m)`,
      `Total Height: ${h.toFixed(3)} m (Base ${box.min.y.toFixed(2)}m)`
    );
    return box;
  }

  function getSelectedPlacement() {
    if (!selectedMeshNodeId || !partGroups.has(selectedMeshNodeId)) return null;
    const {project} = hooks.get();
    const info = partGroups.get(selectedMeshNodeId);
    return project.placements?.[selectedMeshNodeId] || {
      position: defaultPlacementForPartName(info.label),
      rotation: [0, 0, 0],
      scale: 1,
    };
  }

  function refreshSelectionOutline() {
    const entry = selectedMeshNodeId ? partGroups.get(selectedMeshNodeId) : null;
    if (entry && !entry.hidden) {
      computeItemWorldBox(entry, selectionWorldBox);
      selectionBox.visible = !selectionWorldBox.isEmpty();
      const pl = getSelectedPlacement();
      if (!gizmo.isDragging && pl) {
        gizmo.attach(blenderPosToThreeVec(pl.position), pl);
      }
    } else {
      selectionBox.visible = false;
      gizmo.detach();
    }
  }

  function syncTransformInputsFromSelected() {
    const hasSel = selectedMeshNodeId && partGroups.has(selectedMeshNodeId);
    const card = document.querySelector('#vpTransformCard');
    card.style.opacity = hasSel ? '1' : '0.5';
    card.style.pointerEvents = hasSel ? 'auto' : 'none';
    if (!hasSel) {
      selectedPartTitle.textContent = tr('✥ 选中部件空间变换', '✥ Part Transform');
      return;
    }
    const info = partGroups.get(selectedMeshNodeId);
    selectedPartTitle.textContent = `✥ ${info.label}`;
    const pl = getSelectedPlacement();
    const [sx, sy, sz] = normalizePlacementScale(pl.scale);
    const setNum = (id, val) => {
      const el = document.getElementById(id);
      if (el && document.activeElement !== el) {
        el.value = String(Number((Number(val) || 0).toFixed(3)));
      }
    };
    const zeroSafe = v => (Math.abs(v) < 1e-6 ? 0 : v);
    // Inspector X/Y/Z align with Unity/Three world axes: X=Blender X, Y=Blender Z (Up), Z=-Blender Y (Front)
    setNum('tfPosXNum', pl.position?.[0] ?? 0);
    setNum('tfPosZNum', pl.position?.[2] ?? 0.85);
    setNum('tfPosYNum', zeroSafe(-(pl.position?.[1] ?? 0)));
    setNum('tfRotXNum', pl.rotation?.[0] ?? 0);
    setNum('tfRotZNum', pl.rotation?.[2] ?? 0);
    setNum('tfRotYNum', zeroSafe(-(pl.rotation?.[1] ?? 0)));
    setNum('tfScaleXNum', sx);
    setNum('tfScaleZNum', sz);
    setNum('tfScaleYNum', sy);
  }

  function applyPlacementToScenePart(meshNodeId) {
    const {project} = hooks.get();
    const entry = partGroups.get(meshNodeId);
    if (!entry) return;
    const pl = project.placements?.[meshNodeId] || {
      position: defaultPlacementForPartName(entry.label),
      rotation: [0, 0, 0],
      scale: 1,
    };
    const mat = computeBlenderPlacementMatrixThree(pl);
    entry.outerGroup.matrixAutoUpdate = false;
    entry.outerGroup.matrix.copy(mat);
    entry.outerGroup.updateMatrixWorld(true);
    updateTotalHeightMetric();
    refreshSelectionOutline();
  }

  function rebuildGuidePlanes(project, files) {
    while (guideGroup.children.length) guideGroup.remove(guideGroup.children[0]);
    for (const u of guideUrls) URL.revokeObjectURL(u);
    guideUrls = [];
    guidePlanes = {front: null, back: null, right: null, left: null};

    const views = connectedAssemblyGuide(project.nodeGraph);
    if (!views) return;
    const h = Number(project.targetHeight) || 1.60;
    const loader = new THREE.TextureLoader();

    const makePlane = (doc, pos, rotY) => {
      const bytes = doc?.path ? files.get(doc.path) : null;
      if (!bytes) return null;
      const url = URL.createObjectURL(new Blob([bytes], {type: doc.mime || 'image/png'}));
      guideUrls.push(url);
      const tex = loader.load(url);
      tex.colorSpace = THREE.SRGBColorSpace;
      const geo = new THREE.PlaneGeometry(h, h);
      const mat = new THREE.MeshBasicMaterial({
        map: tex,
        transparent: true,
        opacity: 0.42,
        side: THREE.DoubleSide,
        depthWrite: false,
      });
      const mesh = new THREE.Mesh(geo, mat);
      mesh.position.set(pos[0], h * 0.5, pos[2]);
      mesh.rotation.y = rotY;
      guideGroup.add(mesh);
      return mesh;
    };

    // Character faces +Z with +Y up:
    // - Front plane sits behind at z = -0.75 facing +Z (rotY = 0)
    // - Back plane sits behind from back view at z = +0.75 facing -Z (rotY = PI)
    // - Right/Side plane (`side` has nose at u=1 -->): rotY = -PI/2 maps local +X (u: 0->1) to +Z (nose!),
    //   facing -X (toward the `right` camera at -dist) while sitting behind the model at x = +0.75.
    // - Left plane: if `views.left` exists (nose at u=0 <--), rotY = +PI/2 maps u=0 to +Z; otherwise reuse
    //   `views.side` with rotY = -PI/2 (DoubleSide keeps u=1 at +Z = screen-left <-- from +X camera!) at x = -0.75.
    guidePlanes.front = makePlane(views.front, [0, 0, -0.75], 0);
    guidePlanes.back = makePlane(views.back, [0, 0, 0.75], Math.PI);
    guidePlanes.right = makePlane(views.right || views.side, [0.75, 0, 0], -Math.PI / 2);
    guidePlanes.left = views.left
      ? makePlane(views.left, [-0.75, 0, 0], Math.PI / 2)
      : makePlane(views.side, [-0.75, 0, 0], -Math.PI / 2);
    syncGuideVisibilityForCamera();
  }

  let syncToken = 0;
  async function syncSceneFromProject() {
    const myToken = ++syncToken;
    const {project, files} = hooks.get();
    const g = ensureNodeGraph(project);
    const connected = connectedAssemblyMeshes(g);

    targetHeightInput.value = String((Number(project.targetHeight) || 1.60).toFixed(2));
    const activeRatio = resolveGraphHeadBodyRatio(g);
    if (headBodyRatioInput) {
      headBodyRatioInput.value = String(activeRatio || 6.8);
    }
    const asmNode = g.nodes.find(n => n.type === 'assembly_export');
    if (asmNode?.params?.materialMode) {
      matModeSelect.value = asmNode.params.materialMode;
    }

    partCountBadge.textContent = String(connected.length);
    emptyOverlay.hidden = connected.length > 0;

    // Keep visibility flags across syncs
    const prevHidden = new Map();
    for (const [k, v] of partGroups.entries()) prevHidden.set(k, v.hidden);

    while (assemblyRoot.children.length) assemblyRoot.remove(assemblyRoot.children[0]);
    partGroups.clear();

    for (const item of connected) {
      try {
        const {obj, localBox} = await loadCandidateObject3D(item.candidate, item.partLabel, files);
        if (myToken !== syncToken) return;
        applyShadingToPartObj(obj, item.index);

        const totalCharH = Number(project.targetHeight) || 1.60;
        project.placements ??= {};
        project.placements[item.meshNodeId] ??= {
          position: defaultPlacementForPartName(item.partLabel, item.index, activeRatio, totalCharH),
          rotation: [0, 0, 0],
          scale: 1,
        };

        const outerGroup = new THREE.Group();
        outerGroup.add(obj);
        const hidden = Boolean(prevHidden.get(item.meshNodeId));
        outerGroup.visible = !hidden;
        assemblyRoot.add(outerGroup);

        partGroups.set(item.meshNodeId, {
          outerGroup,
          localBox,
          label: item.partLabel,
          hidden,
          candidate: item.candidate,
        });
        applyPlacementToScenePart(item.meshNodeId);
      } catch (err) {
        console.warn('Viewport mesh load skipped:', err);
      }
    }

    if (!selectedMeshNodeId || !partGroups.has(selectedMeshNodeId)) {
      selectedMeshNodeId = connected[0]?.meshNodeId || null;
    }

    rebuildGuidePlanes(project, files);
    renderPartsListUI();
    syncTransformInputsFromSelected();
    updateTotalHeightMetric();
    refreshSelectionOutline();
    syncClayAssemblyBannerUI();
    return myToken === syncToken;
  }

  function renderPartsListUI() {
    partsListEl.innerHTML = '';
    if (!partGroups.size) {
      const empty = document.createElement('div');
      empty.style.cssText = 'color:#64748b;font-size:12px;padding:6px 2px';
      empty.textContent = tr('暂无接入部件', 'No connected 3D parts');
      partsListEl.append(empty);
      return;
    }
    for (const [meshNodeId, info] of partGroups.entries()) {
      const row = document.createElement('div');
      row.className = `vp-part-item${selectedMeshNodeId === meshNodeId ? ' selected' : ''}`;
      const nameSpan = document.createElement('span');
      nameSpan.className = 'vp-part-name';
      nameSpan.textContent = info.label;

      const eyeBtn = document.createElement('button');
      eyeBtn.type = 'button';
      eyeBtn.className = 'vp-part-eye';
      eyeBtn.textContent = info.hidden ? '🚫' : '👁';
      eyeBtn.title = tr('显示/隐藏该部件', 'Toggle part visibility');
      eyeBtn.onclick = ev => {
        ev.stopPropagation();
        info.hidden = !info.hidden;
        info.outerGroup.visible = !info.hidden;
        eyeBtn.textContent = info.hidden ? '🚫' : '👁';
        updateTotalHeightMetric();
        refreshSelectionOutline();
      };

      row.onclick = () => {
        selectedMeshNodeId = meshNodeId;
        renderPartsListUI();
        syncTransformInputsFromSelected();
        refreshSelectionOutline();
      };

      row.append(nameSpan, eyeBtn);
      partsListEl.append(row);
    }
  }

  // --- Unity-Style Gizmo Mode Toolbar & Numeric Inspector Binding ---
  stageWrap.querySelectorAll('.vp-cam-btn[data-gizmo]').forEach(btn => {
    btn.onclick = () => gizmo.setMode(btn.dataset.gizmo);
  });

  const uniformScaleBtn = document.querySelector('#vpUniformScaleBtn');
  if (uniformScaleBtn) {
    uniformScaleBtn.onclick = () => {
      uniformScaleLock = !uniformScaleLock;
      uniformScaleBtn.classList.toggle('active', uniformScaleLock);
      uniformScaleBtn.textContent = uniformScaleLock ? tr('🔗 等比', '🔗 Uniform') : tr('🔓 自由轴', '🔓 Per-Axis');
      gizmo.setUniformScaleLock(uniformScaleLock);
    };
  }

  function bindNumericTransformInput(id, applyFn) {
    const numEl = document.getElementById(id);
    if (!numEl) return;
    const handle = commitSave => {
      if (!selectedMeshNodeId || !partGroups.has(selectedMeshNodeId)) return;
      const v = Number.parseFloat(numEl.value);
      if (!Number.isFinite(v)) return;
      const {project} = hooks.get();
      const info = partGroups.get(selectedMeshNodeId);
      project.placements ??= {};
      project.placements[selectedMeshNodeId] ??= {
        position: defaultPlacementForPartName(info.label),
        rotation: [0, 0, 0],
        scale: 1,
      };
      applyFn(project.placements[selectedMeshNodeId], v);
      applyPlacementToScenePart(selectedMeshNodeId);
      syncTransformInputsFromSelected();
      if (commitSave) hooks.changed();
    };
    numEl.addEventListener('input', () => handle(false));
    numEl.addEventListener('change', () => handle(true));
  }

  bindNumericTransformInput('tfPosXNum', (pl, v) => { pl.position[0] = v; });
  bindNumericTransformInput('tfPosZNum', (pl, v) => { pl.position[2] = v; });
  bindNumericTransformInput('tfPosYNum', (pl, v) => { pl.position[1] = -v; });
  bindNumericTransformInput('tfRotXNum', (pl, v) => { pl.rotation[0] = v; });
  bindNumericTransformInput('tfRotZNum', (pl, v) => { pl.rotation[2] = v; });
  bindNumericTransformInput('tfRotYNum', (pl, v) => { pl.rotation[1] = -v; });
  bindNumericTransformInput('tfScaleXNum', (pl, v) => {
    const s = Math.max(0.02, v);
    if (uniformScaleLock) { pl.scale = packPlacementScale([s, s, s]); return; }
    const [, by, bz] = normalizePlacementScale(pl.scale);
    pl.scale = packPlacementScale([s, by, bz]);
  });
  bindNumericTransformInput('tfScaleZNum', (pl, v) => {
    const s = Math.max(0.02, v);
    if (uniformScaleLock) { pl.scale = packPlacementScale([s, s, s]); return; }
    const [bx, by] = normalizePlacementScale(pl.scale);
    pl.scale = packPlacementScale([bx, by, s]);
  });
  bindNumericTransformInput('tfScaleYNum', (pl, v) => {
    const s = Math.max(0.02, v);
    if (uniformScaleLock) { pl.scale = packPlacementScale([s, s, s]); return; }
    const [bx, , bz] = normalizePlacementScale(pl.scale);
    pl.scale = packPlacementScale([bx, s, bz]);
  });

  document.querySelector('#vpResetPartBtn').onclick = () => {
    if (!selectedMeshNodeId || !partGroups.has(selectedMeshNodeId)) return;
    const {project} = hooks.get();
    const info = partGroups.get(selectedMeshNodeId);
    project.placements ??= {};
    project.placements[selectedMeshNodeId] = {
      position: defaultPlacementForPartName(info.label),
      rotation: [0, 0, 0],
      scale: 1,
    };
    applyPlacementToScenePart(selectedMeshNodeId);
    syncTransformInputsFromSelected();
    hooks.changed();
  };

  // --- Uniform Total Height Calibration & Ground Snap ---
  document.querySelector('#vpApplyHeightBtn').onclick = () => {
    const desiredH = Number.parseFloat(targetHeightInput.value);
    if (!Number.isFinite(desiredH) || desiredH < 0.1 || desiredH > 15) return;
    const box = updateTotalHeightMetric();
    if (!box || box.isEmpty()) return;
    const curH = box.max.y - box.min.y;
    if (curH < 1e-4) return;

    const ratio = desiredH / curH;
    const baseMinY = box.min.y;
    const {project} = hooks.get();
    project.targetHeight = desiredH;

    for (const [meshNodeId, info] of partGroups.entries()) {
      const pl = project.placements?.[meshNodeId] || {
        position: defaultPlacementForPartName(info.label),
        rotation: [0, 0, 0],
        scale: 1,
      };
      const [sx, sy, sz] = normalizePlacementScale(pl.scale);
      pl.scale = packPlacementScale([sx * ratio, sy * ratio, sz * ratio]);
      pl.position[0] = Number((pl.position[0] * ratio).toFixed(4));
      pl.position[1] = Number((pl.position[1] * ratio).toFixed(4));
      pl.position[2] = Number(((pl.position[2] - baseMinY) * ratio).toFixed(4));
      project.placements[meshNodeId] = pl;
      applyPlacementToScenePart(meshNodeId);
    }
    syncTransformInputsFromSelected();
    hooks.changed();
    hooks.toast(tr(`✓ 已按总高 ${desiredH.toFixed(2)}m 等比校准并贴齐地面`, `✓ Calibrated assembly to ${desiredH.toFixed(2)}m & grounded`));
  };

  // --- Parametric 3D Head-vs-Body Ratio Re-Calibration ---
  const applyRatioBtn = document.querySelector('#vpApplyRatioBtn');
  if (applyRatioBtn) {
    applyRatioBtn.onclick = () => {
      const desiredR = Math.max(1.5, Math.min(9.5, Number.parseFloat(headBodyRatioInput?.value || '6.8')));
      if (!Number.isFinite(desiredR)) return;
      if (headBodyRatioInput) headBodyRatioInput.value = String(Number(desiredR.toFixed(2)));
      const {project} = hooks.get();
      const g = ensureNodeGraph(project);
      const ps = ensureGraphProportionSpec(g);
      ps.enabled = true;
      ps.archetype = 'custom';
      ps.headRatio = Number(desiredR.toFixed(2));
      ensureGraphProportionSpec(g);
      const desiredTotalH = Math.max(0.1, Number.parseFloat(targetHeightInput?.value || String(project.targetHeight || 1.60)) || 1.60);
      project.targetHeight = desiredTotalH;
      project.placements ??= {};

      let idx = 0;
      for (const [meshNodeId, info] of partGroups.entries()) {
        const baseNormH = Number(info.candidate?.normalization?.height) || defaultHeightForPartName(info.label, null, 1.7);
        const wantPartH = defaultHeightForPartName(info.label, desiredR, desiredTotalH);
        const prevRot = project.placements?.[meshNodeId]?.rotation || [0, 0, 0];
        project.placements[meshNodeId] = {
          position: defaultPlacementForPartName(info.label, idx, desiredR, desiredTotalH),
          rotation: [...prevRot],
          scale: Number(Math.max(0.02, wantPartH / Math.max(0.05, baseNormH)).toFixed(4)),
        };
        applyPlacementToScenePart(meshNodeId);
        idx++;
      }

      // Snap combined assembly lowest point cleanly onto ground plane (Y=0)
      const box = updateTotalHeightMetric();
      if (box && !box.isEmpty() && Math.abs(box.min.y) > 0.002) {
        const deltaZ = -box.min.y;
        for (const [meshNodeId] of partGroups.entries()) {
          if (project.placements[meshNodeId]) {
            project.placements[meshNodeId].position[2] = Number((project.placements[meshNodeId].position[2] + deltaZ).toFixed(4));
            applyPlacementToScenePart(meshNodeId);
          }
        }
      }

      syncTransformInputsFromSelected();
      hooks.changed();
      hooks.toast(tr(
        `✓ 已将 3D 部件按 ${desiredR} 头身（总高 ${desiredTotalH.toFixed(2)}m）重新配比并贴地`,
        `✓ Re-proportioned 3D parts to ${desiredR}H (total ${desiredTotalH.toFixed(2)}m) & grounded`
      ));
    };
  }

  window.addEventListener('morphogem-ratio-changed', ev => {
    const r = ev.detail?.ratio;
    if (headBodyRatioInput && r) {
      headBodyRatioInput.value = String(r);
    }
  });

  matModeSelect.onchange = () => {
    const {project} = hooks.get();
    const asm = ensureNodeGraph(project).nodes.find(n => n.type === 'assembly_export');
    if (asm) {
      asm.params.materialMode = matModeSelect.value;
      hooks.changed();
    }
  };

  document.querySelector('#vpExportMergedBtn').onclick = () => {
    const {project} = hooks.get();
    const asm = ensureNodeGraph(project).nodes.find(n => n.type === 'assembly_export');
    hooks.exportGraphAssets(asm?.id || '');
  };

  const vpRigBtn = document.querySelector('#vpExportRiggedBtn');
  if (vpRigBtn) {
    vpRigBtn.onclick = () => {
      if (vpRigBtn.disabled || hooks.isRigExporting?.()) return;
      const {project} = hooks.get();
      const asm = ensureNodeGraph(project).nodes.find(n => n.type === 'assembly_export');
      hooks.exportRiggedAssets?.(asm?.id || '');
    };
  }

  document.querySelector('#vpBackToCanvasBtn').onclick = () => {
    window.dispatchEvent(new CustomEvent('morphogem-switch-workspace', {detail: 'canvas'}));
  };

  // --- Camera Presets & Viewport Toolbar ---
  function setCameraPreset(mode) {
    activeCamMode = mode;
    for (const btn of stageWrap.querySelectorAll('.vp-cam-btn[data-cam]')) {
      btn.classList.toggle('active', btn.dataset.cam === mode);
    }
    const box = updateTotalHeightMetric();
    const centerY = box && !box.isEmpty() ? (box.min.y + box.max.y) * 0.5 : 0.85;
    const span = box && !box.isEmpty() ? Math.max(0.6, (box.max.y - box.min.y) * 0.7) : 1.1;

    if (mode === 'orbit') {
      activeCam = perspCam;
      controls.object = perspCam;
      controls.enableRotate = true;
      perspCam.position.set(0.6, centerY + 0.25, span * 2.8);
      controls.target.set(0, centerY, 0);
      controls.update();
      syncGuideVisibilityForCamera();
      return;
    }

    activeCam = orthoCam;
    controls.object = orthoCam;
    controls.enableRotate = false;
    const aspect = perspCam.aspect || 1.4;
    orthoCam.top = span;
    orthoCam.bottom = -span;
    orthoCam.left = -span * aspect;
    orthoCam.right = span * aspect;
    orthoCam.zoom = 1;
    orthoCam.updateProjectionMatrix();

    const dist = 8;
    // Character faces +Z (+Y up): character's anatomical Right side is -X (nose --> right on screen),
    // and anatomical Left side is +X (nose <-- left on screen).
    if (mode === 'front') orthoCam.position.set(0, centerY, dist);
    else if (mode === 'back') orthoCam.position.set(0, centerY, -dist);
    else if (mode === 'right') orthoCam.position.set(-dist, centerY, 0);
    else if (mode === 'left') orthoCam.position.set(dist, centerY, 0);
    else if (mode === 'top') orthoCam.position.set(0, centerY + dist, 0.001);
    controls.target.set(0, centerY, 0);
    controls.update();
    syncGuideVisibilityForCamera();
  }

  stageWrap.querySelectorAll('.vp-cam-btn[data-cam]').forEach(btn => {
    btn.onclick = () => setCameraPreset(btn.dataset.cam);
  });

  document.querySelector('#vpFitBtn').onclick = () => setCameraPreset(activeCamMode);
  document.querySelector('#vpGuideToggleBtn').onclick = ev => {
    showGuides = !showGuides;
    syncGuideVisibilityForCamera();
    ev.currentTarget.classList.toggle('active', showGuides);
  };
  stageWrap.querySelectorAll('.vp-cam-btn[data-vp-shade]').forEach(btn => {
    btn.onclick = () => setShadingMode(btn.dataset.vpShade);
  });

  if (confirmClayAsmBtn) {
    confirmClayAsmBtn.onclick = () => {
      const {project} = hooks.get();
      const g = ensureNodeGraph(project);
      const res = confirmClayAssemblyAndAdvanceToColoring(g, null, {allowWithoutMesh: true});
      hooks.changed();
      syncClayAssemblyBannerUI();
      window.dispatchEvent(new CustomEvent('morphogem-clay-assembly-confirmed', {detail: res}));
      hooks.toast(tr(
        `✓ 已确认白模拼接对位！${res.advancedCount} 个部件保持独立分件，已全部进入「3.分件上色」阶段！`,
        `✓ Clay assembly confirmed! ${res.advancedCount} separate parts advanced to Stage 3 Per-Part Coloring!`
      ));
    };
  }

  window.addEventListener('morphogem-open-clay-assembly-vp', ev => {
    const mode = ev.detail?.shading === 'clay' ? 'clay' : 'part_clay';
    setShadingMode(mode);
    void syncSceneFromProject();
  });

  document.querySelector('#vpWireframeBtn').onclick = ev => {
    showWireframe = !showWireframe;
    ev.currentTarget.classList.toggle('active', showWireframe);
    let idx = 0;
    for (const info of partGroups.values()) {
      applyShadingToPartObj(info.outerGroup, idx++);
    }
  };

  // Capture-phase gizmo grab + click-to-pick part directly in 3D canvas
  const raycaster = new THREE.Raycaster();
  const pointer = new THREE.Vector2();
  renderer.domElement.addEventListener('pointerdown', ev => {
    if (ev.button !== 0) return;
    if (gizmo.handlePointerDown(ev, getSelectedPlacement())) {
      ev.stopImmediatePropagation();
      return;
    }
    const rect = renderer.domElement.getBoundingClientRect();
    pointer.x = ((ev.clientX - rect.left) / rect.width) * 2 - 1;
    pointer.y = -((ev.clientY - rect.top) / rect.height) * 2 + 1;
    raycaster.setFromCamera(pointer, activeCam);
    const roots = [];
    const ownerMap = new Map();
    for (const [id, info] of partGroups.entries()) {
      if (!info.hidden) {
        roots.push(info.outerGroup);
        info.outerGroup.traverse(o => ownerMap.set(o, id));
      }
    }
    const hits = raycaster.intersectObjects(roots, true);
    if (hits.length) {
      const pickedId = ownerMap.get(hits[0].object);
      if (pickedId && pickedId !== selectedMeshNodeId) {
        selectedMeshNodeId = pickedId;
        renderPartsListUI();
        syncTransformInputsFromSelected();
        refreshSelectionOutline();
      }
    }
  }, {capture: true});

  function isRenderLoopAllowed() {
    return (
      viewportActive &&
      !desktopTabHidden &&
      !document.hidden &&
      !contextLost &&
      !document.body.classList.contains('node-graph-active') &&
      !document.body.classList.contains('viewport-2d-active')
    );
  }

  // Capture zero-drift orthographic multi-view PNGs + normal/depth maps from the assembled 3D model
  // for cross-dimensional 3D -> 2.5D head-morph & dynamic-lighting generation.
  async function captureOrthographic25DBundle({size = 768, yawDeg = 22, pitchDeg = 16} = {}) {
    const ready = await syncSceneFromProject();
    if (!ready || contextLost) {
      throw Error(tr('3D 视口正在刷新或不可用，请稍后重试。', '3D viewport changed or is unavailable. Please retry.'));
    }
    assemblyRoot.updateMatrixWorld(true);
    const box = new THREE.Box3();
    for (const info of partGroups.values()) {
      if (!info.hidden) box.expandByObject(info.outerGroup);
    }
    if (box.isEmpty()) {
      throw Error(
        tr(
          '当前 3D 视口尚未接入任何可见 3D 部件网格！请先在画布跑通 3D 建模节点，或手动在 2.5D 视口导入分层包。',
          'No visible 3D part meshes in the 3D viewport yet. Run 3D mesh nodes first or import a 2.5D bundle directly.'
        )
      );
    }

    const center = box.getCenter(new THREE.Vector3());
    const dim = box.getSize(new THREE.Vector3());
    const maxSpan = Math.max(dim.x, dim.y, dim.z, 0.2);
    const half = maxSpan * 0.58;
    const dist = Math.max(3.5, maxSpan * 3.0);

    const capCam = new THREE.OrthographicCamera(-half, half, half, -half, 0.05, dist * 3);
    const prevGridVis = grid.visible;
    const prevGuideVis = guideGroup.visible;
    const prevSelVis = selectionBox.visible;
    const prevGizmoVis = gizmo.root.visible;
    const prevOverride = scene.overrideMaterial;
    const prevBg = scene.background;
    const prevClearColor = new THREE.Color();
    renderer.getClearColor(prevClearColor);
    const prevClearAlpha = renderer.getClearAlpha();
    const prevPixelRatio = renderer.getPixelRatio();
    const prevSize = renderer.getSize(new THREE.Vector2());

    const capCanvas = document.createElement('canvas');
    capCanvas.width = size;
    capCanvas.height = size;
    const capCtx = capCanvas.getContext('2d');
    if (!capCtx) throw Error(tr('无法初始化采样画布', 'Could not initialize capture canvas'));
    const normalMat = new THREE.MeshNormalMaterial({side: THREE.DoubleSide});
    const depthMat = new THREE.MeshDepthMaterial({side: THREE.DoubleSide});

    const renderViewDataUrl = (yawRad, pitchRad, overrideMat = null, clearHex = 0x000000, clearAlpha = 0) => {
      scene.overrideMaterial = overrideMat;
      scene.background = null;
      renderer.setClearColor(clearHex, clearAlpha);
      const cp = Math.cos(pitchRad);
      const sp = Math.sin(pitchRad);
      const sy = Math.sin(yawRad);
      const cy = Math.cos(yawRad);
      capCam.position.set(
        center.x + dist * cp * sy,
        center.y + dist * sp,
        center.z + dist * cp * cy
      );
      capCam.lookAt(center);
      capCam.updateProjectionMatrix();
      capCam.updateMatrixWorld(true);
      renderer.render(scene, capCam);
      capCtx.clearRect(0, 0, size, size);
      capCtx.drawImage(renderer.domElement, 0, 0, size, size);
      return capCanvas.toDataURL('image/png');
    };

    try {
      grid.visible = false;
      guideGroup.visible = false;
      selectionBox.visible = false;
      gizmo.root.visible = false;
      renderer.setPixelRatio(1);
      renderer.setSize(size, size, false);

      const yawR = THREE.MathUtils.degToRad(yawDeg);
      const pitchR = THREE.MathUtils.degToRad(pitchDeg);

      const views = {
        front: renderViewDataUrl(0, 0, null, 0x000000, 0),
        left: renderViewDataUrl(-yawR, 0, null, 0x000000, 0),
        right: renderViewDataUrl(yawR, 0, null, 0x000000, 0),
        up: renderViewDataUrl(0, pitchR, null, 0x000000, 0),
        down: renderViewDataUrl(0, -pitchR, null, 0x000000, 0),
      };

      const normalMap = renderViewDataUrl(0, 0, normalMat, 0x8080ff, 1);

      // Tight near/far depth range around the character bounding sphere so depth maps have rich dynamic contrast
      const radius = Math.max(0.1, dim.length() * 0.55);
      capCam.near = Math.max(0.05, dist - radius);
      capCam.far = dist + radius;
      const depthMap = renderViewDataUrl(0, 0, depthMat, 0x000000, 1);

      return {
        views,
        normalMap,
        depthMap,
        width: size,
        height: size,
      };
    } finally {
      scene.overrideMaterial = prevOverride;
      scene.background = prevBg;
      grid.visible = prevGridVis;
      guideGroup.visible = prevGuideVis;
      selectionBox.visible = prevSelVis;
      gizmo.root.visible = prevGizmoVis;
      normalMat.dispose();
      depthMat.dispose();
      renderer.setClearColor(prevClearColor, prevClearAlpha);
      renderer.setPixelRatio(prevPixelRatio);
      renderer.setSize(prevSize.x, prevSize.y, false);
    }
  }

  function animateFrame() {
    animateRafId = 0;
    if (!isRenderLoopAllowed()) return;
    controls.update();
    gizmo.updateScale();
    renderer.render(scene, activeCam);
    if (isRenderLoopAllowed()) {
      animateRafId = requestAnimationFrame(animateFrame);
    }
  }

  function stopAnimateLoop() {
    if (animateRafId) {
      cancelAnimationFrame(animateRafId);
      animateRafId = 0;
    }
  }

  function startAnimateLoop() {
    if (!animateRafId && isRenderLoopAllowed()) {
      animateRafId = requestAnimationFrame(animateFrame);
    }
  }

  function syncAnimateLoop() {
    // The gizmo also listens for W/E/R on window, even when the 3D canvas is hidden.
    gizmo.enabled = isRenderLoopAllowed();
    gizmo.root.visible = gizmo.enabled && gizmo.attached;
    if (gizmo.enabled) startAnimateLoop();
    else stopAnimateLoop();
  }

  renderer.domElement.addEventListener('webglcontextlost', ev => {
    ev.preventDefault();
    contextLost = true;
    syncAnimateLoop();
  });
  renderer.domElement.addEventListener('webglcontextrestored', () => {
    contextLost = false;
    resizeViewport();
    syncAnimateLoop();
  });
  document.addEventListener('visibilitychange', syncAnimateLoop);

  resizeViewport();
  syncAnimateLoop();

  return {
    sync: syncSceneFromProject,
    resize: resizeViewport,
    setShadingMode,
    setActive: flag => {
      viewportActive = Boolean(flag);
      syncAnimateLoop();
    },
    setDesktopHidden: flag => {
      desktopTabHidden = Boolean(flag);
      syncAnimateLoop();
    },
    getOrthoCameraPosition: () => ({x: orthoCam.position.x, y: orthoCam.position.y, z: orthoCam.position.z, mode: activeCamMode}),
    captureOrthographic25DBundle,
    refreshLabels: () => {
      renderPartsListUI();
      syncTransformInputsFromSelected();
      updateTotalHeightMetric();
    },
  };
}
