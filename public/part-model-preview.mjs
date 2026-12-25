// MorphoGem High-Performance On-Demand Single-Part 2D Views × 3D Clay/Model Inspector
// Zero WebGL contexts on node cards; single lazily-allocated WebGLRenderer with strict
// demand-driven rendering (0% idle CPU/GPU) and bounded LRU geometry/material disposal.

import * as THREE from 'three';
import {tr} from './i18n.mjs';
import {mountStudioLight} from './studio-light.mjs';
import {openImageZoom} from './image-zoom.mjs';
import {OrbitControls} from './vendor/OrbitControls.js';
import {GLTFLoader} from './vendor/GLTFLoader.js';
import {FBXLoader} from './vendor/FBXLoader.js';
import {clonePreviewModel, enhancePreviewTextures, previewCacheKey, withPreviewTextures} from './preview-materials.mjs';
import {
  ensureNodeGraph,
  getNode,
  incomingEdges,
  getViewKeysForNode,
  resolveUpstreamMeshNode,
  resolveUpstreamViewsNode,
  resolveDownstreamScorerNode,
  scorerPassed,
  defaultHeightForPartName,
} from './node-graph.mjs';

const MAX_CACHE = 6;

const VIEW_LABELS = Object.freeze({
  front: '正视图',
  left: '左视图',
  right: '右视图',
  back: '背视图',
  top: '顶视图',
  bottom: '底视图',
  iso: '斜视图',
  iso_back: '背斜视',
  underside: '底斜视',
  design: '细化母版',
  board: '打分拼图',
});

const DIRECTIONAL_VIEWS = new Set(['front', 'left', 'right', 'back', 'top', 'bottom']);

const STAGE_LABELS = Object.freeze({
  clay: '白模阶段',
  clay_assembly: '白模拼接阶段',
  coloring: '上色阶段',
  material: '材质阶段',
});

function formatCount(n) {
  const num = Number(n) || 0;
  if (num >= 1_000_000) return `${(num / 1_000_000).toFixed(2)}M`;
  if (num >= 1_000) return `${(num / 1_000).toFixed(1)}K`;
  return String(num);
}

function disposeObject3D(root, protectedMat) {
  if (!root) return;
  const geometries = new Set();
  const materials = new Set();
  const textures = new Set();

  root.traverse(obj => {
    if (obj.geometry) geometries.add(obj.geometry);
    const collectMat = mat => {
      if (!mat) return;
      const list = Array.isArray(mat) ? mat : [mat];
      for (const m of list) {
        if (!m || m === protectedMat) continue;
        materials.add(m);
        for (const val of Object.values(m)) {
          if (val && val.isTexture) textures.add(val);
        }
      }
    };
    collectMat(obj.material);
  });

  for (const t of textures) {
    try { t.dispose(); } catch {}
  }
  for (const m of materials) {
    try { m.dispose(); } catch {}
  }
  for (const g of geometries) {
    try { g.dispose(); } catch {}
  }
}

function collectMeshStats(root) {
  let verts = 0;
  let tris = 0;
  let submeshes = 0;
  let hasTextures = false;

  root.traverse(obj => {
    if (!obj.isMesh || !obj.geometry) return;
    submeshes++;
    const geom = obj.geometry;
    const pos = geom.getAttribute('position');
    if (pos) verts += pos.count;
    if (geom.index) {
      tris += Math.floor(geom.index.count / 3);
    } else if (pos) {
      tris += Math.floor(pos.count / 3);
    }
    const mats = Array.isArray(obj.material) ? obj.material : [obj.material];
    for (const m of mats) {
      if (m && (m.map || m.emissiveMap || m.normalMap || m.roughnessMap || m.metalnessMap)) {
        hasTextures = true;
      }
    }
  });

  return {verts, tris, submeshes, hasTextures};
}

function isGlbBytes(bytes, filePath = '') {
  const lower = String(filePath || '').toLowerCase();
  if (lower.endsWith('.glb') || lower.endsWith('.gltf')) return true;
  if (bytes && bytes.byteLength >= 4) {
    return bytes[0] === 0x67 && bytes[1] === 0x6c && bytes[2] === 0x54 && bytes[3] === 0x46; // 'glTF'
  }
  return false;
}

export function createPartModelPreviewController({hooks, fileUrl, onOpenAssemblyViewport} = {}) {
  let dialog = document.querySelector('#ngPartModelPreviewDialog');
  if (!dialog) {
    dialog = document.createElement('dialog');
    dialog.id = 'ngPartModelPreviewDialog';
    dialog.className = 'ng-modal pmp-dialog';
    dialog.innerHTML = `
      <div class="pmp-shell">
        <div class="pmp-header">
          <div class="pmp-title-wrap">
            <h3 id="pmpTitle">🗿 单件视图 × 3D 白模检视</h3>
            <span id="pmpSubtitle" class="pmp-subtitle"></span>
            <span id="pmpStageBadge" class="pmp-badge" hidden></span>
            <span id="pmpScoreBadge" class="pmp-badge pmp-badge-score" hidden></span>
          </div>
          <div class="pmp-header-actions">
            <div id="pmpExportGroup" class="pmp-export-group" hidden>
              <button type="button" id="pmpExportFbxBtn" class="pmp-sm-btn pmp-exp-btn" title="直接导出当前版本 FBX（未达标也可导出）">⬇ FBX</button>
              <button type="button" id="pmpExportGlbBtn" class="pmp-sm-btn pmp-exp-btn" title="直接导出当前版本 GLB（未达标也可导出）">⬇ GLB</button>
              <button type="button" id="pmpExportBothBtn" class="pmp-sm-btn pmp-exp-btn pmp-exp-primary" title="同时导出当前版本 FBX + GLB（未达标也可导出）">⬇ FBX+GLB</button>
            </div>
            <button type="button" id="pmpGoAssemblyBtn" class="ng-btn-secondary pmp-sm-btn" title="切换到 3D 合体组装视口">🧊 去合体视口</button>
            <button type="button" id="pmpCloseBtn" class="ng-btn-secondary pmp-sm-btn">✕ 关闭</button>
          </div>
        </div>

        <div class="pmp-split">
          <section class="pmp-pane pmp-pane-2d">
            <div class="pmp-pane-bar">
              <div class="pmp-btn-group">
                <button type="button" id="pmpViewSingleModeBtn" class="pmp-tool-btn active" title="单图大屏与右侧 3D 视角联动">单图联动</button>
                <button type="button" id="pmpViewGridModeBtn" class="pmp-tool-btn" title="所有参考视图平铺同屏对照">多图平铺</button>
              </div>
              <div class="pmp-btn-group" id="pmpBackdropGroup">
                <button type="button" class="pmp-tool-btn active" data-bg="checker" title="透明棋盘格底">棋盘</button>
                <button type="button" class="pmp-tool-btn" data-bg="black" title="纯黑底">黑底</button>
                <button type="button" class="pmp-tool-btn" data-bg="white" title="纯白底">白底</button>
              </div>
            </div>
            <div id="pmpViewPills" class="pmp-view-pills"></div>
            <div id="pmpViewsContainer" class="pmp-views-stage pmp-bg-checker"></div>
          </section>

          <section class="pmp-pane pmp-pane-3d">
            <div class="pmp-pane-bar">
              <div class="pmp-btn-group">
                <button type="button" id="pmpClayBtn" class="pmp-tool-btn active" title="纯白雕塑泥材质，专注检视剪影与倒角（快捷键 C）">🗿 白模</button>
                <button type="button" id="pmpTexBtn" class="pmp-tool-btn" title="原始材质与烘焙贴图预览（快捷键 C）">🎨 原材质</button>
                <button type="button" id="pmpAlbedoBtn" class="pmp-tool-btn" hidden></button>
                <button type="button" id="pmpWireBtn" class="pmp-tool-btn" title="叠加/关闭拓扑线框（快捷键 W）">🕸️ 线框</button>
              </div>
              <div id="pmpLight"></div>
            </div>
            <div class="pmp-cam-bar" id="pmpCamBar">
              <button type="button" class="pmp-cam-btn active" data-cam="orbit" title="自由透视旋转（快捷键 0）">🔄 自由</button>
              <button type="button" class="pmp-cam-btn" data-cam="front" title="正交前视图（快捷键 1）">正</button>
              <button type="button" class="pmp-cam-btn" data-cam="left" title="正交左视图（快捷键 2）">左</button>
              <button type="button" class="pmp-cam-btn" data-cam="right" title="正交右视图（快捷键 3）">右</button>
              <button type="button" class="pmp-cam-btn" data-cam="back" title="正交背视图（快捷键 4）">背</button>
              <button type="button" class="pmp-cam-btn" data-cam="top" title="正交顶视图（快捷键 5）">顶</button>
              <button type="button" class="pmp-cam-btn" data-cam="bottom" title="正交底视图（快捷键 6）">底</button>
              <button type="button" id="pmpFitBtn" class="pmp-cam-btn" title="重置并居中构图">🎯 居中</button>
            </div>
            <div class="pmp-canvas-wrap">
              <div id="pmpCanvasHost" class="pmp-canvas-host"></div>
              <div id="pmpEmptyOverlay" class="pmp-empty-overlay" hidden></div>
            </div>
            <div id="pmpCandidateBar" class="pmp-candidate-bar" hidden></div>
          </section>
        </div>

        <div class="pmp-footer">
          <span id="pmpMeshStats" class="pmp-stats">按需渲染 · 空闲 0% GPU 占用</span>
          <span class="pmp-kbd-hint">拖拽旋转 · Shift + 拖拽调光 · 滚轮缩放 · 右键平移 · 快捷键 1~6 切换正交视角 · C 切换白模/原材质 · W 线框</span>
        </div>
      </div>
    `;
    document.body.append(dialog);
  }

  const titleEl = dialog.querySelector('#pmpTitle');
  const subtitleEl = dialog.querySelector('#pmpSubtitle');
  const stageBadgeEl = dialog.querySelector('#pmpStageBadge');
  const scoreBadgeEl = dialog.querySelector('#pmpScoreBadge');
  const goAssemblyBtn = dialog.querySelector('#pmpGoAssemblyBtn');
  const exportGroupEl = dialog.querySelector('#pmpExportGroup');
  const exportFbxBtn = dialog.querySelector('#pmpExportFbxBtn');
  const exportGlbBtn = dialog.querySelector('#pmpExportGlbBtn');
  const exportBothBtn = dialog.querySelector('#pmpExportBothBtn');
  const closeBtn = dialog.querySelector('#pmpCloseBtn');

  const viewSingleModeBtn = dialog.querySelector('#pmpViewSingleModeBtn');
  const viewGridModeBtn = dialog.querySelector('#pmpViewGridModeBtn');
  const backdropGroup = dialog.querySelector('#pmpBackdropGroup');
  const viewPillsEl = dialog.querySelector('#pmpViewPills');
  const viewsContainerEl = dialog.querySelector('#pmpViewsContainer');

  const clayBtn = dialog.querySelector('#pmpClayBtn');
  const texBtn = dialog.querySelector('#pmpTexBtn');
  const albedoBtn = dialog.querySelector('#pmpAlbedoBtn');
  const wireBtn = dialog.querySelector('#pmpWireBtn');
  const lightHost = dialog.querySelector('#pmpLight');
  const camBar = dialog.querySelector('#pmpCamBar');
  const fitBtn = dialog.querySelector('#pmpFitBtn');
  const canvasHost = dialog.querySelector('#pmpCanvasHost');
  const emptyOverlay = dialog.querySelector('#pmpEmptyOverlay');
  const candidateBar = dialog.querySelector('#pmpCandidateBar');
  const meshStatsEl = dialog.querySelector('#pmpMeshStats');

  // --- Shared Clay Material & Bounded LRU Cache ---
  const CLAY_MATERIAL = new THREE.MeshStandardMaterial({
    color: 0xd8dadf,
    roughness: 0.56,
    metalness: 0.06,
    side: THREE.DoubleSide,
  });

  const gltfLoader = new GLTFLoader();
  const modelCache = new Map(); // cacheKey -> { template, localBox, stats }

  // --- Lazily Initialized Single WebGL Context ---
  let renderer = null;
  let webglInitError = '';
  let scene = null;
  let keyLight = null;
  let rimLight = null;
  let gridHelper = null;
  let perspCam = null;
  let orthoCam = null;
  let activeCam = null;
  let controls = null;
  let modelHost = null;
  let resizeObserver = null;

  // --- Active Modal State ---
  let isOpen = false;
  let rafId = 0;
  let isTicking = false;
  let loadToken = 0;

  let currentNodeId = '';
  let inspection = null; // Local-only Agent versions never enter the mutable project graph.
  let inspectionRequest = null;
  let exportingCurrent = false;
  let currentMeshNodeId = '';
  let currentCandidateId = '';
  let agentReferences = null;
  let currentViews = []; // [{ key, label, doc, url }]
  let activeViewKey = 'front';
  let viewLayoutMode = 'single'; // 'single' | 'grid'
  let backdropMode = 'checker'; // 'checker' | 'black' | 'white'
  let shadingMode = 'clay'; // 'clay' | 'textured' | 'albedo'
  let showWireframe = false;
  let activeCamMode = 'orbit'; // 'orbit' | 'front' | 'left' | 'right' | 'back' | 'top' | 'bottom'
  let activePreview = null;
  let activeLocalBox = null;
  let activeStats = null;

  function resizeViewport() {
    if (!renderer || !perspCam || !orthoCam || !isOpen) return;
    const rect = canvasHost.getBoundingClientRect();
    const w = Math.max(120, Math.floor(rect.width));
    const h = Math.max(120, Math.floor(rect.height));
    renderer.setSize(w, h, false);
    const aspect = w / h;
    perspCam.aspect = aspect;
    perspCam.updateProjectionMatrix();

    const span = activeLocalBox && !activeLocalBox.isEmpty()
      ? Math.max(0.55, Math.max(
          activeLocalBox.max.y - activeLocalBox.min.y,
          activeLocalBox.max.x - activeLocalBox.min.x,
          activeLocalBox.max.z - activeLocalBox.min.z
        ) * 0.68)
      : 0.9;
    orthoCam.top = span;
    orthoCam.bottom = -span;
    orthoCam.left = -span * aspect;
    orthoCam.right = span * aspect;
    orthoCam.updateProjectionMatrix();
    requestRender();
  }

  function renderTick() {
    rafId = 0;
    if (!isOpen || !renderer || !scene || !activeCam) return;
    isTicking = true;
    const needsMore = controls ? Boolean(controls.update()) : false;
    isTicking = false;
    renderer.render(scene, activeCam);
    if (needsMore && isOpen) {
      rafId = requestAnimationFrame(renderTick);
    }
  }

  function requestRender() {
    if (!isOpen || !renderer || isTicking) return;
    if (!rafId) {
      rafId = requestAnimationFrame(renderTick);
    }
  }

  function ensureRenderer() {
    if (renderer || webglInitError) return Boolean(renderer);
    try {
      renderer = new THREE.WebGLRenderer({
        antialias: true,
        alpha: false,
        powerPreference: 'high-performance',
      });
      renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, 1.75));
      renderer.outputColorSpace = THREE.SRGBColorSpace;
      renderer.toneMapping = THREE.ACESFilmicToneMapping;
      renderer.toneMappingExposure = 1.06;
      renderer.shadowMap.enabled = false;
      renderer.setClearColor(0x1e2128, 1);
      renderer.domElement.className = 'pmp-webgl-canvas';
      renderer.domElement.addEventListener('webglcontextlost', ev => {
        ev.preventDefault();
        if (rafId) {
          cancelAnimationFrame(rafId);
          rafId = 0;
        }
      });
      renderer.domElement.addEventListener('webglcontextrestored', () => {
        if (isOpen) {
          resizeViewport();
          requestRender();
        }
      });
      canvasHost.append(renderer.domElement);

      scene = new THREE.Scene();

      const hemiLight = new THREE.HemisphereLight(0xf8fafc, 0x262c3a, 1.15);
      hemiLight.position.set(0, 4, 0);
      scene.add(hemiLight);

      keyLight = new THREE.DirectionalLight(0xfffaf0, 1.35);
      scene.add(keyLight);

      rimLight = new THREE.DirectionalLight(0x93c5fd, 0.55);
      scene.add(rimLight);
      const angle = THREE.MathUtils.degToRad(38);
      keyLight.position.set(Math.sin(angle)*3.8, 3.1, Math.cos(angle)*3.8);
      rimLight.position.set(-keyLight.position.x, 2, -keyLight.position.z);
      mountStudioLight(lightHost, renderer.domElement, keyLight, rimLight, requestRender);

      gridHelper = new THREE.GridHelper(2.2, 22, 0x3b82f6, 0x2d3340);
      gridHelper.position.y = -0.5;
      scene.add(gridHelper);

      modelHost = new THREE.Group();
      scene.add(modelHost);

      perspCam = new THREE.PerspectiveCamera(34, 1.25, 0.02, 80);
      perspCam.position.set(0.85, 0.35, 2.35);

      orthoCam = new THREE.OrthographicCamera(-1, 1, 1, -1, 0.01, 80);
      orthoCam.position.set(0, 0, 8);

      activeCam = perspCam;

      controls = new OrbitControls(perspCam, renderer.domElement);
      controls.enableDamping = true;
      controls.dampingFactor = 0.09;
      controls.target.set(0, 0, 0);
      controls.addEventListener('change', requestRender);

      resizeObserver = new ResizeObserver(() => {
        if (isOpen) resizeViewport();
      });
      resizeObserver.observe(canvasHost);
      return true;
    } catch (err) {
      webglInitError = err?.message || 'WebGL 初始化失败';
      return false;
    }
  }

  function applyShadingToActiveModel() {
    lightHost.hidden = shadingMode === 'albedo';
    activePreview?.apply(shadingMode, showWireframe, CLAY_MATERIAL);
    albedoBtn.classList.toggle('active', shadingMode === 'albedo');
    clayBtn.classList.toggle('active', shadingMode === 'clay');
    texBtn.classList.toggle('active', shadingMode === 'textured');
    wireBtn.classList.toggle('active', showWireframe);
    requestRender();
  }

  function setCameraPreset(mode, {syncView = true} = {}) {
    activeCamMode = mode || 'orbit';
    for (const btn of camBar.querySelectorAll('.pmp-cam-btn[data-cam]')) {
      btn.classList.toggle('active', btn.dataset.cam === activeCamMode);
    }

    if (syncView && DIRECTIONAL_VIEWS.has(activeCamMode)) {
      const matchingView = currentViews.find(v => v.key === activeCamMode);
      if (matchingView && activeViewKey !== activeCamMode) {
        activeViewKey = activeCamMode;
        renderViewsPane();
      }
    }

    if (!renderer || !perspCam || !orthoCam || !controls) return;

    const box = activeLocalBox && !activeLocalBox.isEmpty() ? activeLocalBox : null;
    const center = box ? box.getCenter(new THREE.Vector3()) : new THREE.Vector3(0, 0, 0);
    const size = box ? box.getSize(new THREE.Vector3()) : new THREE.Vector3(1, 1, 1);
    const maxDim = Math.max(0.45, size.x, size.y, size.z);
    const span = maxDim * 0.68;

    if (activeCamMode === 'orbit') {
      activeCam = perspCam;
      controls.object = perspCam;
      controls.enableRotate = true;
      perspCam.up.set(0, 1, 0);
      perspCam.position.set(center.x + maxDim * 0.72, center.y + maxDim * 0.32, center.z + maxDim * 1.95);
      controls.target.copy(center);
      controls.update();
      requestRender();
      return;
    }

    activeCam = orthoCam;
    controls.object = orthoCam;
    controls.enableRotate = false;
    const aspect = perspCam.aspect || 1.25;
    orthoCam.top = span;
    orthoCam.bottom = -span;
    orthoCam.left = -span * aspect;
    orthoCam.right = span * aspect;
    orthoCam.zoom = 1;
    orthoCam.up.set(0, 1, 0);
    orthoCam.updateProjectionMatrix();

    const dist = Math.max(6, maxDim * 6);
    // Exact same anatomical coordinate convention as public/viewport-3d.mjs:
    // Character/part faces +Z (+Y up): anatomical Right = -X, anatomical Left = +X
    if (activeCamMode === 'front') orthoCam.position.set(center.x, center.y, center.z + dist);
    else if (activeCamMode === 'back') orthoCam.position.set(center.x, center.y, center.z - dist);
    else if (activeCamMode === 'right') orthoCam.position.set(center.x - dist, center.y, center.z);
    else if (activeCamMode === 'left') orthoCam.position.set(center.x + dist, center.y, center.z);
    else if (activeCamMode === 'top') orthoCam.position.set(center.x, center.y + dist, center.z + 0.001);
    else if (activeCamMode === 'bottom') orthoCam.position.set(center.x, center.y - dist, center.z + 0.001);

    controls.target.copy(center);
    controls.update();
    requestRender();
  }

  function touchCacheKey(key, entry) {
    if (modelCache.has(key)) {
      modelCache.delete(key);
    } else if (modelCache.size >= MAX_CACHE) {
      const oldestKey = modelCache.keys().next().value;
      const evicted = modelCache.get(oldestKey);
      modelCache.delete(oldestKey);
      disposeObject3D(evicted?.template, CLAY_MATERIAL);
    }
    modelCache.set(key, entry);
  }

  async function loadCandidateForPreview(cand, partLabel, filesMap, token) {
    const targetH = cand.normalization?.height || defaultHeightForPartName(partLabel) || 1.0;
    const cacheKey = previewCacheKey(cand, targetH);
    if (modelCache.has(cacheKey)) {
      const hit = modelCache.get(cacheKey);
      touchCacheKey(cacheKey, hit);
      return hit;
    }

    let rawObj = null;

    // The proxy is keyed only by mesh bytes and cannot distinguish texture revisions.
    if (cand.sha256 && !cand.resources?.length) {
      try {
        const res = await fetch(`/api/preview-glb/${cand.sha256}.glb`);
        if (res.ok) {
          const buf = await res.arrayBuffer();
          const gltf = await gltfLoader.parseAsync(buf, '');
          rawObj = gltf.scene;
        }
      } catch {
        // Fallback to direct in-memory asset parsing
      }
    }

    // 2. Parse in-memory .glb or .fbx after yielding 1 frame so the dialog & 2D views paint instantly
    if (!rawObj) {
      await new Promise(resolve => requestAnimationFrame(() => resolve()));
      const bytes = filesMap?.get?.(cand.path);
      if (!bytes) throw Error(`未找到模型文件数据：${cand.path}`);
      const ab = bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength);

      if (isGlbBytes(bytes, cand.path)) {
        const gltf = await gltfLoader.parseAsync(ab, '');
        rawObj = gltf.scene;
      } else {
        rawObj = withPreviewTextures(cand.resources, filesMap, requestRender,
          manager => new FBXLoader(manager).parse(ab, ''));
      }
    }

    if (token !== loadToken || !isOpen) {
      disposeObject3D(rawObj, CLAY_MATERIAL);
      return null;
    }
    const normWrapper = new THREE.Group();
    const box = new THREE.Box3().setFromObject(rawObj);
    if (!box.isEmpty()) {
      const size = box.getSize(new THREE.Vector3());
      const center = box.getCenter(new THREE.Vector3());
      const maxAxis = Math.max(size.x, size.y, size.z, 1e-5);
      const sc = size.y > 1e-5 ? targetH / size.y : targetH / maxAxis;
      rawObj.scale.setScalar(sc);
      rawObj.position.set(-center.x * sc, -center.y * sc, -center.z * sc);
    }
    normWrapper.add(rawObj);
    normWrapper.updateMatrixWorld(true);
    const maxAniso = renderer?.capabilities?.getMaxAnisotropy?.() || 8;
    enhancePreviewTextures(normWrapper, maxAniso);

    const stats = collectMeshStats(normWrapper);
    const localBox = new THREE.Box3().setFromObject(normWrapper);
    const entry = {template: normWrapper, localBox, stats};
    touchCacheKey(cacheKey, entry);
    return entry;
  }

  function detachActiveModel() {
    if (modelHost) {
      while (modelHost.children.length) {
        modelHost.remove(modelHost.children[0]);
      }
    }
    activePreview?.dispose();
    activePreview = null;
    activeLocalBox = null;
    activeStats = null;
  }

  function updateStatsFooter(extraText = '') {
    if (activeStats) {
      const texTag = activeStats.hasTextures ? '含贴图' : '纯白模/无贴图';
      meshStatsEl.textContent =
        `顶点 ${formatCount(activeStats.verts)} · 三角面 ${formatCount(activeStats.tris)} · 子网格 ${activeStats.submeshes} · ${texTag} · 按需渲染（空闲 0% GPU）`;
    } else if (extraText) {
      meshStatsEl.textContent = extraText;
    } else {
      meshStatsEl.textContent = '按需渲染 · 空闲 0% GPU 占用';
    }
  }

  function createZoomButton(index) {
    const button = document.createElement('button');
    button.type = 'button';
    button.className = 'pmp-tool-btn';
    button.style.cssText = 'position:absolute;top:6px;right:6px;cursor:zoom-in';
    button.textContent = tr('放大', 'Zoom');
    button.title = tr('放大查看单图', 'Enlarge image');
    button.setAttribute('aria-label', `${button.title}: ${currentViews[index].label}`);
    button.onclick = () => openImageZoom(currentViews, index);
    return button;
  }

  function renderViewsPane() {
    viewSingleModeBtn.classList.toggle('active', viewLayoutMode === 'single');
    viewGridModeBtn.classList.toggle('active', viewLayoutMode === 'grid');
    viewsContainerEl.className = `pmp-views-stage pmp-bg-${backdropMode}${viewLayoutMode === 'grid' ? ' is-grid' : ''}`;

    viewPillsEl.innerHTML = '';
    if (!currentViews.length) {
      viewsContainerEl.innerHTML = '<div class="pmp-2d-empty">暂未检测到上游 2D 参考视图<br><span>连接「拆分视图」或「拆分件」节点后将自动同步对照</span></div>';
      return;
    }

    if (!currentViews.some(v => v.key === activeViewKey)) {
      activeViewKey = currentViews[0].key;
    }

    for (const item of currentViews) {
      const pill = document.createElement('button');
      pill.type = 'button';
      pill.className = `pmp-view-pill${item.key === activeViewKey ? ' active' : ''}`;
      pill.dataset.viewKey = item.key;
      pill.textContent = item.label;
      pill.onclick = () => {
        activeViewKey = item.key;
        renderViewsPane();
        if (DIRECTIONAL_VIEWS.has(item.key)) {
          setCameraPreset(item.key, {syncView: false});
        }
      };
      viewPillsEl.append(pill);
    }

    viewsContainerEl.innerHTML = '';
    if (viewLayoutMode === 'single') {
      const cur = currentViews.find(v => v.key === activeViewKey) || currentViews[0];
      const fig = document.createElement('figure');
      fig.className = 'pmp-single-figure';
      const img = document.createElement('img');
      img.src = cur.url;
      img.alt = cur.label;
      img.loading = 'eager';
      img.decoding = 'async';
      const cap = document.createElement('figcaption');
      cap.textContent = DIRECTIONAL_VIEWS.has(cur.key)
        ? `${cur.label}（点击其他方向标签可与右侧 3D 正交视角同步）`
        : cur.label;
      fig.style.position = 'relative';
      fig.append(img, cap, createZoomButton(currentViews.indexOf(cur)));
      viewsContainerEl.append(fig);
    } else {
      const grid = document.createElement('div');
      grid.className = `pmp-views-grid${currentViews.length >= 5 ? ' cols-3' : ' cols-2'}`;
      for (const [index, item] of currentViews.entries()) {
        const cell = document.createElement('div');
        cell.style.cssText = 'position:relative;display:grid';
        const card = document.createElement('button');
        card.type = 'button';
        card.className = `pmp-grid-card${item.key === activeViewKey ? ' active' : ''}`;
        card.title = DIRECTIONAL_VIEWS.has(item.key) ? `点击切到 3D ${item.label}` : item.label;
        const img = document.createElement('img');
        img.src = item.url;
        img.alt = item.label;
        img.loading = 'lazy';
        img.decoding = 'async';
        const cap = document.createElement('span');
        cap.textContent = item.label;
        card.append(img, cap);
        card.onclick = () => {
          activeViewKey = item.key;
          renderViewsPane();
          if (DIRECTIONAL_VIEWS.has(item.key)) {
            setCameraPreset(item.key, {syncView: false});
          }
        };
        cell.append(card, createZoomButton(index));
        grid.append(cell);
      }
      viewsContainerEl.append(grid);
    }
  }

  function renderCandidateBar(meshNode) {
    const cands = Array.isArray(meshNode?.data?.candidates) ? meshNode.data.candidates : [];
    if (meshNode?.data?.agentAsset && cands.length) {
      const current = cands.find(c => c.id === currentCandidateId) || cands[0];
      const best = cands.reduce((top,c) => c.stage === current.stage && c.partId === current.partId &&
        Number.isFinite(c.score) && (!top || c.score >= top.score) ? c : top, null);
      scoreBadgeEl.hidden = !Number.isFinite(current.score);
      scoreBadgeEl.classList.toggle('is-passed',current === best);
      scoreBadgeEl.textContent = `${tr('综合分','Overall')} ${current.score ?? '—'}`;
      candidateBar.replaceChildren();
      candidateBar.hidden = cands.length < 2;
      if (candidateBar.hidden) return;
      const choose = cand => {
        if (!cand || currentCandidateId === cand.id) return;
        currentCandidateId = cand.id;
        currentViews = agentViews(cand);
        activeViewKey = activeCamMode;
        titleEl.textContent = `Blender Agent · v${cand.version} · ${cand.stage}`;
        renderViewsPane();
        renderCandidateBar(meshNode);
        loadAndDisplayCurrentCandidate();
      };
      const picker = document.createElement('select');
      picker.className = 'pmp-cand-btn';
      picker.setAttribute('aria-label',tr('预览版本','Preview version'));
      for (const c of cands) {
        const adopted = !inspection && meshNode.data.selectedId === c.id ? tr(' · 已采用',' · Adopted') : '';
        picker.add(new Option(`V${c.version} · ${STAGE_LABELS[c.stage] || c.stage} · ${c.score ?? '—'}${adopted}`,c.id));
      }
      const index = cands.indexOf(current);
      picker.selectedIndex = index;
      picker.onchange = () => choose(cands[picker.selectedIndex]);
      const jump = (text,cand) => {
        const button = document.createElement('button');
        button.type = 'button';
        button.className = 'pmp-cand-btn';
        button.disabled = !cand;
        button.textContent = text;
        button.onclick = () => choose(cand);
        return button;
      };
      candidateBar.append(jump(tr('‹ 上一版','‹ Previous'),cands[index-1]),picker,jump(tr('下一版 ›','Next ›'),cands[index+1]));
      if (best) candidateBar.append(jump(`★ ${tr('综合最高','Best overall')} ${best.score} · V${best.version}`,best));
      return;
    }
    if (cands.length <= 1) {
      candidateBar.hidden = true;
      candidateBar.innerHTML = '';
      return;
    }
    candidateBar.hidden = false;
    candidateBar.innerHTML = '<span class="pmp-cand-label"></span>';
    candidateBar.firstElementChild.textContent = tr('候选模型：', 'Candidates:');
    cands.forEach((cand, idx) => {
      const isViewing = cand.id === currentCandidateId;
      const isSelected = cand.id === (meshNode.data.selectedId || cands[0]?.id);
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = `pmp-cand-btn${isViewing ? ' active' : ''}`;
      btn.textContent = `${isSelected ? '★ ' : ''}候选 ${idx + 1}${cand.stage ? ` (${STAGE_LABELS[cand.stage] || cand.stage})` : ''}`;
      btn.onclick = () => {
        if (currentCandidateId === cand.id) return;
        currentCandidateId = cand.id;
        renderCandidateBar(meshNode);
        loadAndDisplayCurrentCandidate();
      };
      candidateBar.append(btn);
    });
    // Agent checkpoints are selected by the workspace, not by inspecting an old version.
    if (currentCandidateId && currentCandidateId !== meshNode.data.selectedId) {
      const pickBtn = document.createElement('button');
      pickBtn.type = 'button';
      pickBtn.className = 'pmp-cand-apply';
      pickBtn.textContent = '✓ 设为当前采用候选';
      pickBtn.onclick = () => {
        meshNode.data.selectedId = currentCandidateId;
        hooks?.changed?.();
        hooks?.toast?.('已切换该节点当前采用的 3D 候选模型');
        renderCandidateBar(meshNode);
      };
      candidateBar.append(pickBtn);
    }
  }

  async function loadAndDisplayCurrentCandidate() {
    const myToken = ++loadToken;
    inspectionRequest?.abort();
    inspectionRequest = null;
    const {project, files} = inspection || hooks.get();
    const graph = ensureNodeGraph(project);
    const meshNode = currentMeshNodeId ? getNode(graph, currentMeshNodeId) : null;
    const cands = Array.isArray(meshNode?.data?.candidates) ? meshNode.data.candidates : [];
    const cand = cands.find(c => c.id === currentCandidateId) || cands[0] || null;

    detachActiveModel();

    if (!cand) {
      emptyOverlay.hidden = false;
      emptyOverlay.innerHTML = `
        <div class="pmp-empty-box">
          <strong>暂无已生成的 3D 模型网格</strong>
          <p>请先在节点上完成 BlenderMCP / Tripo 建模，或导入已有模型后再检视 3D 白模。</p>
          <p class="pmp-empty-sub">左侧 2D 参考视图仍可直接浏览与放大对照。</p>
        </div>
      `;
      updateStatsFooter('等待 3D 模型产出 · 2D 视图可正常查看');
      requestRender();
      return;
    }

    if (!ensureRenderer()) {
      emptyOverlay.hidden = false;
      emptyOverlay.innerHTML = `
        <div class="pmp-empty-box">
          <strong>3D WebGL 视口不可用</strong>
          <p>${webglInitError || '当前环境未启用 WebGL 渲染'}</p>
        </div>
      `;
      updateStatsFooter('WebGL 不可用');
      return;
    }

    emptyOverlay.hidden = false;
    emptyOverlay.innerHTML = '<div class="pmp-loading-pill">⏳ 正在载入 3D 白模网格…</div>';
    updateStatsFooter('正在解析 3D 模型…');

    const pvNode = resolveUpstreamViewsNode(graph, currentNodeId);
    const partLabel = pvNode?.params?.partName || meshNode?.params?.title || '部件';

    try {
      if (inspection) inspectionRequest = new AbortController();
      const asset = inspection ? await inspection.load(cand, inspectionRequest.signal) : {candidate:cand,files};
      if (myToken !== loadToken || !isOpen) return;
      const entry = await loadCandidateForPreview(asset.candidate, partLabel, asset.files, myToken);
      if (!entry || myToken !== loadToken || !isOpen) return;

      const {template, localBox, stats} = entry;
      activePreview = clonePreviewModel(template);
      activeLocalBox = localBox.clone();
      activeStats = stats;
      modelHost.add(activePreview.obj);

      if (gridHelper && localBox && !localBox.isEmpty()) {
        gridHelper.position.y = localBox.min.y;
      }

      emptyOverlay.hidden = true;
      resizeViewport();
      applyShadingToActiveModel();
      setCameraPreset(activeCamMode, {syncView: false});
      updateStatsFooter();
    } catch (err) {
      if (myToken !== loadToken || !isOpen) return;
      emptyOverlay.hidden = false;
      emptyOverlay.innerHTML = `
        <div class="pmp-empty-box">
          <strong>3D 网格载入失败</strong>
          <p>${err?.message || String(err)}</p>
          <p class="pmp-empty-sub">左侧 2D 视图与参数不受影响，可重新生成或导入模型。</p>
        </div>
      `;
      updateStatsFooter('3D 载入失败 · 已降级仅显示 2D 视图');
      requestRender();
    }
  }

  function resolvePreviewContext(nodeId) {
    const {project} = inspection || hooks.get();
    const graph = ensureNodeGraph(project);
    const targetNode = getNode(graph, nodeId);
    const meshNode = resolveUpstreamMeshNode(graph, nodeId);
    const viewsNode = resolveUpstreamViewsNode(graph, nodeId);
    const scorerNode = targetNode?.type === 'model_scorer'
      ? targetNode
      : meshNode
        ? resolveDownstreamScorerNode(graph, meshNode.id)
        : null;

    let designNode = null;
    if (viewsNode) {
      const se = incomingEdges(graph, viewsNode.id, 'source')[0];
      const up = se ? getNode(graph, se.fromNode) : null;
      if (up?.type === 'part_design') designNode = up;
    }

    const views = [];
    if (viewsNode?.data?.views) {
      const orderedKeys = getViewKeysForNode(viewsNode);
      for (const k of orderedKeys) {
        const doc = viewsNode.data.views[k];
        if (doc?.path) {
          const url = fileUrl?.(doc);
          if (url) views.push({key: k, label: VIEW_LABELS[k] || k, doc, url});
        }
      }
    }
    if (designNode?.data?.image?.path) {
      const url = fileUrl?.(designNode.data.image);
      if (url) views.push({key: 'design', label: `🎨 ${VIEW_LABELS.design}`, doc: designNode.data.image, url});
    }
    if (scorerNode?.data?.boardImage?.path) {
      const url = fileUrl?.(scorerNode.data.boardImage);
      if (url) views.push({key: 'board', label: `📊 ${VIEW_LABELS.board}`, doc: scorerNode.data.boardImage, url});
    }

    return {graph, targetNode, meshNode, viewsNode, designNode, scorerNode, views};
  }

  function agentViews(candidate) {
    if (inspection) return candidate.views;
    const refs = agentReferences?.get(candidate.id);
    if (refs?.length) return refs;
    const doc = candidate.previewImage;
    return doc ? [{key:'front',label:tr('正视图','Front'),doc,url:fileUrl(doc)}] : [];
  }

  function open(nodeId, options = {}) {
    agentReferences = options.references || null;
    inspection = options.inspection || null;
    if (inspection) {
      const node={id:nodeId,type:'model_preview',params:{title:'Blender Agent'},data:{agentAsset:{id:nodeId},candidates:inspection.candidates,selectedId:nodeId}};
      inspection.project={nodeGraph:{version:1,nodes:[node],edges:[]}};
    }
    const ctx = resolvePreviewContext(nodeId);
    if (!ctx.targetNode) {
      hooks?.toast?.('未找到可预览的目标节点');
      return;
    }

    currentNodeId = nodeId;
    currentMeshNodeId = ctx.meshNode?.id || '';
    currentViews = ctx.views;

    const cands = Array.isArray(ctx.meshNode?.data?.candidates) ? ctx.meshNode.data.candidates : [];
    const selCand = cands.find(c => c.id === ctx.meshNode?.data?.selectedId) || cands[0] || null;
    currentCandidateId = options.candidateId || selCand?.id || '';

    const partName = ctx.viewsNode?.params?.partName || ctx.meshNode?.params?.title || ctx.targetNode.params?.title || '未命名部件';
    titleEl.textContent = `🗿 单件预检：${partName}`;
    subtitleEl.textContent = ctx.views.length
      ? `${ctx.views.filter(v => DIRECTIONAL_VIEWS.has(v.key)).length} 张参考视图 · 组装前独立白模检视`
      : '组装前独立 3D 模型检视';

    const isAgent = ctx.meshNode?.type === 'model_preview' && Boolean(ctx.meshNode.data?.agentAsset);
    albedoBtn.hidden = !isAgent;
    if (isAgent) {
      albedoBtn.textContent = tr('固有色', 'Albedo');
      albedoBtn.title = tr('不受灯光和色调映射影响，优先显示贴图原色', 'Unlit texture or material color without tone mapping');
      const viewing = cands.find(c => c.id === currentCandidateId);
      titleEl.textContent = viewing ? `Blender Agent · v${viewing.version} · ${viewing.stage}` : partName;
      if (viewing) {
        currentViews = agentViews(viewing);
      }
      subtitleEl.textContent = tr('版本仅供观察，切换预览不会回退建模进度。', 'Viewing an earlier version does not roll back the build.');
    }
    if (ctx.meshNode?.type === 'blender_model') {
      const st = ctx.meshNode.params?.stage || 'clay';
      stageBadgeEl.hidden = false;
      stageBadgeEl.textContent = STAGE_LABELS[st] || st;
    } else if (ctx.meshNode?.type === 'tripo_mesh' || ctx.meshNode?.type === 'tripo_retexture') {
      stageBadgeEl.hidden = false;
      stageBadgeEl.textContent = ctx.meshNode.type === 'tripo_retexture' ? 'UV·上色' : 'Tripo 网格';
    } else {
      stageBadgeEl.hidden = true;
    }

    if (ctx.scorerNode && ctx.scorerNode.data?.currentScore != null) {
      scoreBadgeEl.hidden = false;
      const passed = scorerPassed(ctx.scorerNode, ctx.graph);
      const evaluated = STAGE_LABELS[ctx.scorerNode.data.evaluatedStage] || '';
      scoreBadgeEl.textContent = `${evaluated}评分 ${ctx.scorerNode.data.currentScore}%${passed ? ' ✓' : ''}`;
      scoreBadgeEl.classList.toggle('is-passed', passed);
    } else {
      scoreBadgeEl.hidden = true;
    }

    const prefShading = options.defaultShading || ctx.targetNode.params?.defaultShading || 'clay';
    if (prefShading === 'wireframe') {
      shadingMode = 'clay';
      showWireframe = true;
    } else if (prefShading === 'textured' || (isAgent && prefShading === 'albedo')) {
      shadingMode = prefShading;
      showWireframe = false;
    } else {
      shadingMode = 'clay';
      showWireframe = false;
    }

    activeCamMode = options.camera || 'orbit';
    activeViewKey = currentViews[0]?.key || 'front';

    renderViewsPane();
    renderCandidateBar(ctx.meshNode);
    syncExportControls(cands.length > 0);

    isOpen = true;
    if (!dialog.open) {
      dialog.showModal();
    }

    ensureRenderer();
    resizeViewport();
    applyShadingToActiveModel();
    setCameraPreset(activeCamMode, {syncView: false});
    loadAndDisplayCurrentCandidate();
  }

  function close() {
    loadToken++;
    isOpen = false;
    if (rafId) {
      cancelAnimationFrame(rafId);
      rafId = 0;
    }
    detachActiveModel();
    if (dialog.open) {
      dialog.close();
    }
  }

  // --- Wire UI Controls ---
  closeBtn.onclick = close;
  dialog.addEventListener('close', () => {
    inspectionRequest?.abort();
    inspectionRequest = null;
    candidateBar.replaceChildren();
    inspection = null;
    agentReferences = null;
    loadToken++;
    isOpen = false;
    if (rafId) {
      cancelAnimationFrame(rafId);
      rafId = 0;
    }
    detachActiveModel();
  });

  dialog.addEventListener('click', ev => {
    if (ev.target === dialog) close();
  });

  function syncExportControls(hasCandidate) {
    if (!exportGroupEl) return;
    const canExport = Boolean(hasCandidate && (inspection?.onExport || hooks?.exportNodeCandidate));
    exportGroupEl.hidden = !canExport;
    for (const btn of [exportFbxBtn, exportGlbBtn, exportBothBtn]) {
      if (btn) btn.disabled = !canExport || exportingCurrent;
    }
  }

  async function handlePreviewExport(formats) {
    if (exportingCurrent || !currentCandidateId) return;
    exportingCurrent = true;
    syncExportControls(true);
    try {
      if (inspection?.onExport) {
        await inspection.onExport({candidateId: currentCandidateId, formats});
      } else if (hooks?.exportNodeCandidate) {
        await hooks.exportNodeCandidate({
          nodeId: currentMeshNodeId || currentNodeId,
          candidateId: currentCandidateId,
          formats,
        });
      }
    } catch {
      // toast already shown by controller
    } finally {
      exportingCurrent = false;
      const ctx = currentNodeId ? resolvePreviewContext(currentNodeId) : null;
      const hasCand = Boolean(ctx?.meshNode?.data?.candidates?.length);
      syncExportControls(hasCand);
    }
  }

  exportFbxBtn?.addEventListener('click', () => void handlePreviewExport(['fbx']));
  exportGlbBtn?.addEventListener('click', () => void handlePreviewExport(['glb']));
  exportBothBtn?.addEventListener('click', () => void handlePreviewExport(['fbx', 'glb']));

  goAssemblyBtn.onclick = () => {
    close();
    onOpenAssemblyViewport?.();
  };

  viewSingleModeBtn.onclick = () => {
    viewLayoutMode = 'single';
    renderViewsPane();
  };
  viewGridModeBtn.onclick = () => {
    viewLayoutMode = 'grid';
    renderViewsPane();
  };

  backdropGroup.querySelectorAll('button[data-bg]').forEach(btn => {
    btn.onclick = () => {
      backdropMode = btn.dataset.bg || 'checker';
      backdropGroup.querySelectorAll('button[data-bg]').forEach(b => b.classList.toggle('active', b === btn));
      renderViewsPane();
    };
  });

  clayBtn.onclick = () => {
    shadingMode = 'clay';
    applyShadingToActiveModel();
  };
  texBtn.onclick = () => {
    shadingMode = 'textured';
    applyShadingToActiveModel();
  };
  albedoBtn.onclick = () => {
    shadingMode = 'albedo';
    applyShadingToActiveModel();
  };
  wireBtn.onclick = () => {
    showWireframe = !showWireframe;
    applyShadingToActiveModel();
  };

  camBar.querySelectorAll('.pmp-cam-btn[data-cam]').forEach(btn => {
    btn.onclick = () => setCameraPreset(btn.dataset.cam, {syncView: true});
  });

  fitBtn.onclick = () => setCameraPreset(activeCamMode, {syncView: false});

  // Keyboard shortcuts while preview dialog is open
  dialog.addEventListener('keydown', ev => {
    if (!isOpen) return;
    if (ev.target && (ev.target.tagName === 'INPUT' || ev.target.tagName === 'TEXTAREA' || ev.target.tagName === 'SELECT')) return;
    const key = ev.key.toLowerCase();
    if (key === '0') { ev.preventDefault(); setCameraPreset('orbit', {syncView: false}); }
    else if (key === '1') { ev.preventDefault(); setCameraPreset('front', {syncView: true}); }
    else if (key === '2') { ev.preventDefault(); setCameraPreset('left', {syncView: true}); }
    else if (key === '3') { ev.preventDefault(); setCameraPreset('right', {syncView: true}); }
    else if (key === '4') { ev.preventDefault(); setCameraPreset('back', {syncView: true}); }
    else if (key === '5') { ev.preventDefault(); setCameraPreset('top', {syncView: true}); }
    else if (key === '6') { ev.preventDefault(); setCameraPreset('bottom', {syncView: true}); }
    else if (key === 'c') {
      ev.preventDefault();
      shadingMode = shadingMode === 'clay' ? 'textured' : 'clay';
      applyShadingToActiveModel();
    } else if (key === 'w') {
      ev.preventDefault();
      showWireframe = !showWireframe;
      applyShadingToActiveModel();
    }
  });

  function clearCache() {
    loadToken++;
    detachActiveModel();
    CLAY_MATERIAL.dispose();
    for (const entry of modelCache.values()) {
      disposeObject3D(entry?.template, CLAY_MATERIAL);
    }
    modelCache.clear();
  }

  function refreshIfOpen() {
    if (!isOpen || !currentNodeId) return;
    const curShading = showWireframe && shadingMode === 'clay' ? 'wireframe' : shadingMode;
    open(currentNodeId, {defaultShading: curShading, camera: activeCamMode, inspection, references:agentReferences, candidateId:currentCandidateId});
  }

  return {
    open,
    close,
    refreshIfOpen,
    clearCache,
    isOpen: () => isOpen,
    getCacheSize: () => modelCache.size,
  };
}
