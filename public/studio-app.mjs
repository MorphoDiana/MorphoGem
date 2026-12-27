// MorphoGem Clean-Room Studio Application Controller (zh-CN & en ONLY)
import {
  getLocale,
  setLocale,
  onLocaleChange,
  tr,
} from './i18n.mjs';
import {
  createNewProject,
  packProject,
  unpackProject,
  validateProject,
  zipStoreBytes,
} from './mgem-project.mjs';
import {
  GRAPH_VIEWS_4,
  ensureNodeGraph,
  getNode,
  incomingEdges,
  isMeshNodeType,
  isLive2DNodeType,
  connectedLive2DRigNode,
  nodeInputStamp,
  collectReferencedGraphPaths,
  registerGraphDocument,
  pruneUnusedGraphDocuments,
  resolveDownstreamScorerNode,
  resolveUpstreamMeshNode,
  resolveUpstreamViewsNode,
  selectAi2DTargets,
  selectAiPipelineTargets,
  selectAgyStageExecution,
  AGY_STAGE_IDS,
} from './node-graph.mjs';
import {initNodeCanvas} from './node-canvas.mjs';
import {initViewport3D} from './viewport-3d.mjs';
import {initViewport2D} from './viewport-2d.mjs';
import {initAgySessionsUI} from './agy-sessions-ui.mjs';
import {showProductionDialog} from './automatic-production.mjs';
import {createLive2DOperations} from './live2d-workshop.mjs';
import {initWorkshops} from './workshops.mjs';
import {initWorkshopAssistant} from './workshop-assistant.mjs';
import {readStageConfirmation,readProductionOptions} from './ai-config.mjs';
import {mergeLibrary, pruneLibrary} from './workshop-assets.mjs';
import {saveDraft, clearDraft, recoverDraft, getDraft} from './workshop-drafts.mjs';
import {initProjectFolders} from './project-folders.mjs';

const UI_STRINGS = {
  menuFile: ['文件', 'File'],
  menuEdit: ['编辑', 'Edit'],
  menuNew: ['新建工程', 'New Project'],
  menuOpen: ['导入 / 打开 .mgem…', 'Import / Open .mgem...'],
  menuRecent: ['最近历史项目…', 'Recent Projects...'],
  menuQuickSave: ['立即保存工程', 'Save Now'],
  menuSaveMgem: ['导出工程包 (.mgem)', 'Export Package (.mgem)'],
  menuExportMerged: ['合并导出 3D 模型 (FBX/GLB/Blend)', 'Merge & Export 3D (FBX/GLB/Blend)'],
  menuOpenProjectsDir: ['打开项目目录 (Projects)', 'Open Projects Folder'],
  manageProjectFolders: ['管理工程目录…', 'Manage Project Folders…'],
  menuOpenExportsDir: ['打开导出目录 (Exports)', 'Open Exports Folder'],
  menuChooseExportsDir: ['更改默认导出目录…', 'Change Default Export Folder...'],
  menuOpenModsDir: ['打开扩展包目录 (Mods)', 'Open Mods Folder'],
  menuCopyMcp: ['🤖 agy CLI 与本地引擎设置…', '🤖 agy CLI & Local Engines...'],
  menuPrefs: ['偏好设置…', 'Preferences...'],
  hdrNew: ['+ 新建', '+ New'],
  hdrRecent: ['📂 历史项目', '📂 Projects'],
  hdrOpen: ['打开 .mgem', 'Open .mgem'],
  hdrExportMgem: ['💾 导出包', '💾 Export .mgem'],
  hdrSettings: ['⚙ 设置', '⚙ Settings'],
  camOrbit: ['自由透视', 'Orbit'],
  camFront: ['正视', 'Front'],
  camRight: ['右视', 'Right'],
  camLeft: ['左视', 'Left'],
  camBack: ['背视', 'Back'],
  camTop: ['顶视', 'Top'],
  vpFit: ['居中适应', 'Fit View'],
  vpGuide: ['比例垫图', 'Ref Guide'],
  vpShadeTex: ['🎨 原材质', '🎨 Textured'],
  vpShadeClay: ['🗿 全白模', '🗿 Clay'],
  vpShadePartClay: ['🌈 分件色', '🌈 Part ID'],
  vpWireframe: ['网格线框', 'Wireframe'],
  vpEmptyTitle: ['尚未接入已生成的 3D 部件网格', 'No Generated 3D Part Meshes Connected Yet'],
  vpEmptyDesc: [
    '请先在「节点蓝图画布」完成四视图拆解并运行 Tripo 3D 建模节点，且确保建模节点连入了「3D 合体对位与最终导出」终点节点。',
    'Complete 4-view decomposition and run your Tripo 3D mesh nodes on the Node Graph Canvas first, ensuring they are wired into the Assembly Export node.',
  ],
  vpBackCanvas: ['← 返回节点蓝图画布', '← Back to Node Graph Canvas'],
  vpPartsTitle: ['🧩 已接入的 3D 部件', '🧩 Connected 3D Parts'],
  vpTransformTitle: ['✥ 选中部件空间变换', '✥ Part Transform'],
  vpUniformLock: ['🔗 等比', '🔗 Uniform'],
  vpGizmoHint: ['在 3D 视口内直接拖拽世界空间手柄操作：W 移动 · E 旋转 · R 缩放（Shift 吸附 · Esc 取消）', 'Drag world-space handles directly in 3D: W Move · E Rotate · R Scale (Shift snap · Esc cancel)'],
  gizmoMove: ['✥ 移动 (W)', '✥ Move (W)'],
  gizmoRotate: ['↻ 旋转 (E)', '↻ Rotate (E)'],
  gizmoScale: ['⤢ 缩放 (R)', '⤢ Scale (R)'],
  vpResetPart: ['重置', 'Reset'],
  tfPos: ['位置 (m)', 'Position'],
  tfRot: ['旋转 (°)', 'Rotation'],
  tfScaleVec: ['缩放', 'Scale'],
  vpExportTitle: ['📦 整体身高与合并导出', '📦 Total Height & Merge Export'],
  vpTargetHeightLabel: ['目标总身高 (m)', 'Target Total Height (m)'],
  vpApplyHeightBtn: ['校准总高与贴地', 'Fit Height & Ground'],
  vpHeadBodyRatioLabel: ['📏 3D 头身比例 (头数 1.5~9.5)', '📏 3D Head-Body Ratio (1.5~9.5H)'],
  vpApplyRatioBtn: ['重配头身比例', 'Apply Ratio'],
  vpMaterialModeLabel: ['Blender 导出着色器模式', 'Blender Export Shader'],
  matPbr: ['PBR 标准材质（通用推荐）', 'PBR Standard Material (Recommended)'],
  matToon: ['Anime Toon 二次元赛璐璐材质', 'Anime Cel-Toon Material'],
  vpExportBtn: ['📦 合并导出最终模型 (FBX + GLB + Blend)', '📦 Merge & Export Final Assets (FBX + GLB + Blend)'],
  vpExportRigBtn: ['🦴 一键 VRM 绑骨并挂回独立头发 (FBX + GLB + Blend)', '🦴 1-Click VRM Auto-Rig + Head-Bound Hair (FBX + GLB + Blend)'],
  settingsTitle: ['⚙ 工作台与引擎设置', '⚙ Studio & Engine Settings'],
  settingsLangTitle: ['🌐 界面与 AI 提示词语言 / Language', '🌐 UI & AI Prompt Language'],
  settingsDirTitle: ['📁 当前活跃工程存储位置', '📁 Active Project Storage Path'],
  recentTitle: ['📂 本地历史项目 (Projects)', '📂 Recent Local Projects'],
  promptModalTitle: ['🤖 软件内 agy CLI 阶段提示词详情', '🤖 In-App agy CLI Stage Prompt'],
  promptModalHint: [
    '关联节点已进入局部锁定保护。软件将自动通过内置 agy CLI 独立会话执行当前阶段并实时回写工程，无需跨软件复制粘贴或配置外部 MCP；下方仅用于查看本次阶段提示词原文。',
    'Target nodes are locally locked for safety. MorphoGem executes this stage via an isolated in-app agy CLI session and syncs outputs directly—no cross-app copy/paste or external MCP required.',
  ],
  btnCancelLock: ['🔓 取消本次任务并解锁节点', '🔓 Cancel & Unlock Nodes'],
  btnCopyPrompt: ['📋 一键复制完整指令', '📋 Copy Full Prompt'],
  btnDone: ['完成', 'Done'],
  btnClose: ['关闭', 'Close'],
};

let state = {
  project: createNewProject({locale: getLocale()}),
  files: new Map(),
  activeMeta: null,
  lastPromptText: '',
  lockState: {
    active: false,
    status: 'idle',
    id: null,
    stage: null,
    lockedNodeIds: [],
    targetNodeIds: [],
    progress: '',
  },
};

const nameInput = document.querySelector('#projectNameInput');
const saveStatusPill = document.querySelector('#saveStatusPill');
const localeSwitchBtn = document.querySelector('#localeSwitchBtn');
const toastEl = document.querySelector('#studioToast');
const settingsDlg = document.querySelector('#previewSettingsDialog');
const recentDlg = document.querySelector('#recentProjectsDialog');
const promptDlg = document.querySelector('#aiPromptDialog');
const promptTextarea = document.querySelector('#aiPromptTextarea');

let toastTimer = null;
export function showToast(msg, durationMs = 3400) {
  if (!toastEl) return;
  toastEl.textContent = String(msg || '');
  toastEl.hidden = false;
  if (toastTimer) {
    clearTimeout(toastTimer);
    toastTimer = null;
  }
  // Pass durationMs <= 0 or Infinity for a persistent toast until replaced
  if (Number.isFinite(durationMs) && durationMs > 0) {
    toastTimer = setTimeout(() => {
      toastEl.hidden = true;
      toastTimer = null;
    }, durationMs);
  }
}

function triggerDownload(blob, filename) {
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  document.body.append(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 5000);
}

function parseDownloadFilename(res, fallbackName) {
  const cd = res.headers.get('content-disposition') || '';
  const utf8Match = /filename\*\s*=\s*UTF-8''([^;\r\n]+)/i.exec(cd);
  if (utf8Match?.[1]) {
    try { return decodeURIComponent(utf8Match[1].trim()); } catch {}
  }
  const plainMatch = /filename\s*=\s*"?([^";\r\n]+)"?/i.exec(cd);
  return plainMatch?.[1]?.trim() || fallbackName;
}

function isGlbPayload(bytes, filePath = '') {
  if (/\.glb$/i.test(String(filePath || ''))) return true;
  return Boolean(bytes && bytes.byteLength >= 4 &&
    bytes[0] === 0x67 && bytes[1] === 0x6c && bytes[2] === 0x54 && bytes[3] === 0x46);
}

function setSaveBadge(mode, customText = '') {
  saveStatusPill.classList.remove('saving', 'saved');
  if (mode === 'saving') {
    saveStatusPill.classList.add('saving');
    saveStatusPill.textContent = customText || tr('保存中…', 'Saving...');
  } else if (mode === 'saved') {
    saveStatusPill.classList.add('saved');
    saveStatusPill.textContent = customText || tr('✓ 已自动保存', '✓ Saved');
  } else {
    saveStatusPill.textContent = customText || tr('已就绪', 'Ready');
  }
}

let saveTimer = null;
let savingPromise = null;
let rigExportInFlight = false;
let viewsRequestInFlight = false;
let lastSavedDocsKey = '';
let lastSyncedDiskSha256 = '';
let lastSyncedProjectSnap = null;
let hasUnsavedLocalEdits = false;
let externalSyncPromise = null;
let projectRevision = 0;
let switchingProject = false;
let workshops = null;
let workshopAssistant = null;
let draftPending = false;
let waitingForAgentSync = false;
let stagingDraft = null;

function backgroundProductionActive() {
  const plane=agyUiCtrl?.getMasterPlaneState?.();
  return plane?.projectId===state.project.id && ['RUNNING','PAUSING'].includes(plane?.data?.state);
}
function isModelingBusy() {
  return viewsRequestInFlight || waitingForAgentSync || state.lockState.active ||
    !!agyUiCtrl?.getSessionsState?.()?.running || backgroundProductionActive();
}

async function stageWhileBusy() {
  const id = state.project.id;
  if (hasUnsavedLocalEdits) {
    draftPending = true;
    const pending = saveDraft(state.project, state.files, lastSyncedProjectSnap);
    stagingDraft = pending;
    try { await pending; }
    finally { if (stagingDraft === pending) stagingDraft = null; }
    if (state.project.id === id && draftPending) setSaveBadge('idle', tr('已暂存 · 等待合并','Staged · waiting to merge'));
  }
}

async function restoreWorkshopDraft() {
  const id = state.project.id;
  const draft = await getDraft(id);
  if (!draft || state.project.id !== id) return;
  if (!window.confirm(tr('检测到未合并的工坊草稿，恢复角色资产和 Live2D 修改？',
    'Restore staged character assets and Live2D edits from the previous session?'))) return;
  const restored = await recoverDraft(state.project, state.files, draft);
  validateProject(restored.project);
  if (state.project.id !== id) return;
  Object.assign(state, restored);
  draftPending = true;
  canvasCtrl.render();
  scheduleSave();
}

function projectToken() {
  return {id: state.project.id, revision: projectRevision};
}

function requireCurrentProject(token, returned = state.project) {
  if (switchingProject || token.id !== state.project.id || token.id !== returned?.id || token.revision !== projectRevision) {
    throw Error(tr('工程已切换或修改，已忽略过期结果，请重试。', 'Project changed. Stale result discarded; please retry.'));
  }
}

function markEdited() {
  projectRevision++;
  hasUnsavedLocalEdits = true;
}

function reportError(err) {
  showToast(err?.message || String(err), 5200);
}

async function readSessionResult(res, expectedId) {
  const data = await res.json();
  if (!res.ok || data?.ok === false || !data?.active?.id || data.active.id !== expectedId) {
    throw Error(data?.error || tr(`工程操作失败 (${res.status})`, `Project operation failed (${res.status})`));
  }
  return data.active;
}

function computeProjectDocsKey(proj) {
  if (!proj?.id) return '';
  const docs = Array.isArray(proj.documents) ? proj.documents : [];
  return `${proj.id}|` + docs.map(d => `${d.path}:${d.sha256}`).sort().join(',');
}

function recordSyncedSnapshot(proj, diskSha = '') {
  const normSha = String(diskSha || '').trim().toLowerCase();
  if (normSha) lastSyncedDiskSha256 = normSha;
  if (proj) lastSyncedProjectSnap = structuredClone(proj);
}

function hasAnyNodeOutput(n) {
  const d = n?.data;
  if (!d || typeof d !== 'object') return false;
  if (d.image?.path || d.maskImage?.path || d.boardImage?.path || d.previewImage?.path) return true;
  if (Array.isArray(d.bomParts) && d.bomParts.length > 0) return true;
  if (Array.isArray(d.revisions) && d.revisions.length > 0) return true;
  if (Array.isArray(d.candidates) && d.candidates.length > 0) return true;
  if (d.splitAudit || d.viewsAudit || d.splitAuditHistory?.length || d.viewsAuditHistory?.length) return true;
  if (d.currentScore != null || d.confirmed) return true;
  if (d.views && Object.values(d.views).some(v => Boolean(v?.path))) return true;
  if (isLive2DNodeType(n.type)) {
    return Boolean(d.masterImage?.path || d.layers?.length || d.multiView || d.lighting ||
      d.rigDoc || d.headMorphDoc || d.manifestDoc || d.audit || d.exportRecord);
  }
  return false;
}

async function flushSaveNow(preflight = false) {
  if (savingPromise) return savingPromise;
  if (!preflight && isModelingBusy()) return stageWhileBusy();
  const pending = drainSaves();
  savingPromise = pending;
  try {
    await pending;
  } catch (err) {
    hasUnsavedLocalEdits = true;
    setSaveBadge('idle', tr('未保存', 'Not saved'));
    throw err;
  } finally {
    savingPromise = null;
  }
}

async function drainSaves() {
  if (externalSyncPromise) await externalSyncPromise;
  // Let the last local write finish before clearing its IndexedDB record. A
  // failed draft write still leaves the complete in-memory edits to save.
  if (stagingDraft) await stagingDraft.catch(() => {});
  do {
    clearTimeout(saveTimer);
    saveTimer = null;
    const revision = projectRevision;
    await saveSnapshot();
    // A change during packing or either HTTP request needs its own acknowledged write.
    hasUnsavedLocalEdits = revision !== projectRevision;
  } while (hasUnsavedLocalEdits);
  if (draftPending) {
    draftPending = false;
    // The server has already acknowledged the merge. A blocked local store
    // must not leave the queue waiting for another project write.
    try { await clearDraft(state.project.id); }
    catch (err) { console.warn('Could not remove the merged workshop draft:', err); }
  }
  if (!hasUnsavedLocalEdits) setSaveBadge('saved');
}

async function saveSnapshot() {
      setSaveBadge('saving');
      pruneUnusedGraphDocuments(state.project, state.files);
      const curDocsKey = computeProjectDocsKey(state.project);
      const isSameActiveProject = Boolean(state.activeMeta?.id && state.activeMeta.id === state.project.id);

      // Fast path: when binary documents are unchanged, send ONLY the ~4 KB `project.json`
      // so the renderer UI thread NEVER stalls on multi-hundred-MB `zipSync` during edits/sliders!
      if (isSameActiveProject && lastSavedDocsKey && curDocsKey === lastSavedDocsKey) {
        const cloned = structuredClone(state.project);
        cloned.format = 'morphogem-project';
        cloned.version = 2;
        cloned.updatedAt = new Date().toISOString();
        validateProject(cloned);
        const fastHeaders = {'Content-Type': 'application/json; charset=utf-8'};
        if (lastSyncedDiskSha256) fastHeaders['X-Base-Sha256'] = lastSyncedDiskSha256;
        const fastRes = await fetch('/api/session/save-manifest', {
          method: 'PATCH',
          headers: fastHeaders,
          body: JSON.stringify(cloned),
        });
        if (fastRes.ok) {
          state.activeMeta = await readSessionResult(fastRes, cloned.id);
          recordSyncedSnapshot(cloned, state.activeMeta.sha256);
          return;
        }
        if (fastRes.status !== 409) throw Error(tr(`保存失败 (${fastRes.status})`, `Save failed (${fastRes.status})`));
        const errData = await fastRes.json();
        if (errData?.code === 'DISK_UPDATED_EXTERNALLY') {
          if (!await syncExternalDiskChangesFromServer({sessionData: errData, fromSaveConflict: true})) {
            throw Error(errData.error || tr('无法合并磁盘更改', 'Cannot merge disk changes'));
          }
        }
      }

      const sendFullSave = async () => {
        pruneUnusedGraphDocuments(state.project, state.files);
        const packed = await packProject(state.project, state.files);
        const headers = {'Content-Type': 'application/octet-stream'};
        if (lastSyncedDiskSha256 && state.activeMeta?.id === state.project.id) {
          headers['X-Base-Sha256'] = lastSyncedDiskSha256;
        }
        const res = await fetch('/api/session/save', {
          method: 'PUT',
          headers,
          body: packed.bytes,
        });
        return {res, packed};
      };

      let {res, packed} = await sendFullSave();
      if (res.status === 409) {
        const errData = await res.json().catch(() => ({}));
        if (errData?.code === 'DISK_UPDATED_EXTERNALLY') {
          if (!await syncExternalDiskChangesFromServer({sessionData: errData, fromSaveConflict: true})) {
            throw Error(errData.error || tr('无法合并磁盘更改', 'Cannot merge disk changes'));
          }
          ({res, packed} = await sendFullSave());
        } else {
          throw Error(errData.error || tr('保存冲突', 'Save conflict'));
        }
      }

      state.activeMeta = await readSessionResult(res, packed.project.id);
      lastSavedDocsKey = computeProjectDocsKey(packed.project);
      recordSyncedSnapshot(packed.project, state.activeMeta.sha256);
}

function scheduleSave() {
  markEdited();
  setSaveBadge('saving');
  if (saveTimer) clearTimeout(saveTimer);
  saveTimer = setTimeout(() => {
    if (!switchingProject) void flushSaveNow().catch(reportError);
  }, 420);
}

function updateLockStateFromRequest(reqObj) {
  const wasActive = state.lockState.active;
  const prevSig = JSON.stringify(state.lockState);
  if (!reqObj || (reqObj.status !== 'pending' && reqObj.status !== 'running')) {
    state.lockState = {
      active: false,
      status: 'idle',
      id: null,
      stage: null,
      lockedNodeIds: [],
      targetNodeIds: [],
      progress: '',
      message: '',
      canReopenPrompt: false,
    };
  } else {
    state.lockState = {
      active: true,
      status: reqObj.status,
      id: reqObj.id,
      stage: reqObj.stage || null,
      lockedNodeIds: Array.isArray(reqObj.lockedNodeIds) ? reqObj.lockedNodeIds : [],
      targetNodeIds: Array.isArray(reqObj.targetNodeIds) ? reqObj.targetNodeIds : [],
      progress: reqObj.progress || '',
      message: reqObj.progress || '',
      canReopenPrompt: true,
    };
  }
  if (wasActive !== state.lockState.active || prevSig !== JSON.stringify(state.lockState)) {
    window.dispatchEvent(new CustomEvent('morphogem-lock-change', {detail: state.lockState}));
  }
}

async function syncExternalDiskChangesFromServer({sessionData = null, fromSaveConflict = false} = {}) {
  if (switchingProject && !fromSaveConflict) return false;
  if (externalSyncPromise) return externalSyncPromise;
  externalSyncPromise = (async () => {
    try {
      const res = await fetch('/api/session/file', {cache: 'no-store'});
      if (!res.ok) return false;
      const diskSha = String(res.headers.get('X-Project-Sha256') || sessionData?.active?.sha256 || '').trim().toLowerCase();
      const buf = new Uint8Array(await res.arrayBuffer());
      const {project: diskProj, files: diskFiles} = await unpackProject(buf);
      if (diskProj.id !== state.project.id) return false;
      projectRevision++;

      const diskGraph = ensureNodeGraph(diskProj);
      const liveGraph = ensureNodeGraph(state.project);
      const baseProj = lastSyncedProjectSnap?.id === diskProj.id ? lastSyncedProjectSnap : null;
      const baseGraph = baseProj ? ensureNodeGraph(baseProj) : null;

      const baseNodeMap = new Map((baseGraph?.nodes || []).map(n => [n.id, n]));
      const liveNodeMap = new Map(liveGraph.nodes.map(n => [n.id, n]));

      // 1. Add nodes created externally on disk (e.g. from `register-auto-split`)
      let addedNodeCount = 0;
      for (const dn of diskGraph.nodes) {
        if (!liveNodeMap.has(dn.id) && (!baseGraph || !baseNodeMap.has(dn.id))) {
          const cloned = structuredClone(dn);
          if (cloned.data?.runtimeStatus) cloned.data.runtimeStatus = '';
          liveGraph.nodes.push(cloned);
          liveNodeMap.set(cloned.id, cloned);
          addedNodeCount++;
        }
      }

      // 2. Add edges created externally on disk
      const baseEdgeKeys = baseGraph
        ? new Set(baseGraph.edges.map(e => `${e.fromNode}:${e.fromPort}->${e.toNode}:${e.toPort}`))
        : null;
      const liveEdgeKeys = new Set(liveGraph.edges.map(e => `${e.fromNode}:${e.fromPort}->${e.toNode}:${e.toPort}`));
      for (const de of diskGraph.edges) {
        const k = `${de.fromNode}:${de.fromPort}->${de.toNode}:${de.toPort}`;
        if (!liveEdgeKeys.has(k) && (!baseEdgeKeys || !baseEdgeKeys.has(k)) && liveNodeMap.has(de.fromNode) && liveNodeMap.has(de.toNode)) {
          liveGraph.edges.push(structuredClone(de));
          liveEdgeKeys.add(k);
        }
      }

      // 3. 3-way merge node params & outputs (preserving local edits on untouched nodes!)
      let mergedAutoSplit = 0;
      let mergedDesignCount = 0;
      let mergedViewCount = 0;
      let mergedBlenderCount = 0;
      let mergedMeshCount = 0;
      let mergedLive2DCount = 0;
      const mergedStampNodes = [];

      for (const dn of diskGraph.nodes) {
        const ln = liveNodeMap.get(dn.id);
        if (!ln) continue;
        const bn = baseNodeMap.get(dn.id) || null;

        if (dn.params && typeof dn.params === 'object') {
          ln.params ??= {};
          for (const [pk, pv] of Object.entries(dn.params)) {
            if (bn && JSON.stringify(pv) !== JSON.stringify(bn.params?.[pk])) {
              ln.params[pk] = structuredClone(pv);
            }
          }
        }
        if (addedNodeCount > 0 && bn && ln.x === bn.x && ln.y === bn.y) {
          ln.x = dn.x;
          ln.y = dn.y;
        }

        const diskDataChanged = bn
          ? JSON.stringify(dn.data) !== JSON.stringify(bn.data)
          : (hasAnyNodeOutput(dn) && JSON.stringify(dn.data) !== JSON.stringify(ln.data));
        if (!diskDataChanged) continue;

        const diskWasClean = Boolean(dn.data?.completedStamp && dn.data.completedStamp === nodeInputStamp(diskGraph, dn.id));
        ln.data = structuredClone(dn.data || {});
        if (ln.data.runtimeStatus) ln.data.runtimeStatus = '';
        if (diskWasClean) mergedStampNodes.push(ln);

        if (ln.type === 'auto_split') mergedAutoSplit++;
        else if (ln.type === 'part_design') mergedDesignCount++;
        else if (ln.type === 'part_views' || ln.type === 'balance_views') mergedViewCount++;
        else if (ln.type === 'blender_model' || ln.type === 'model_scorer' || ln.type === 'clay_assembly') mergedBlenderCount++;
        else if (ln.type === 'tripo_mesh' || ln.type === 'tripo_retexture') mergedMeshCount++;
        else if (isLive2DNodeType(ln.type)) mergedLive2DCount++;
      }

      for (const ln of mergedStampNodes) {
        ln.data.completedStamp = nodeInputStamp(liveGraph, ln.id);
      }

      // 4. 3-way merge 3D placements updated externally
      for (const [nid, pl] of Object.entries(diskProj.placements || {})) {
        const basePl = baseProj?.placements?.[nid];
        if (!basePl || JSON.stringify(pl) !== JSON.stringify(basePl)) {
          state.project.placements ??= {};
          if (!state.project.placements[nid] || JSON.stringify(state.project.placements[nid]) === JSON.stringify(basePl)) {
            state.project.placements[nid] = structuredClone(pl);
          }
        }
      }

      // Share the pruning traversal for Live2D layers, rigs, lighting, and historical
      // audit boards. Reconcile unchanged nodes too, without replacing local-only files.
      const referenced = collectReferencedGraphPaths(liveGraph);
      if (state.project.workshop || baseProj?.workshop || diskProj.workshop) {
        mergeLibrary(state.project,baseProj,diskProj);
        pruneLibrary(state.project,state.files);
        for (const item of state.project.workshop.assets) referenced.add(item.path);
      }
      const documents = state.project.documents ??= [];
      const byPath = new Map(documents.map(doc => [doc.path, doc]));
      for (const doc of diskProj.documents) {
        if (!referenced.has(doc.path)) continue;
        const existing = byPath.get(doc.path);
        if (existing?.sha256 === doc.sha256 && state.files.has(doc.path)) continue;
        // unpackProject already checked each disk payload against this manifest.
        state.files.set(doc.path, diskFiles.get(doc.path));
        if (existing) existing.sha256 = doc.sha256;
        else {
          documents.push(doc);
          byPath.set(doc.path, doc);
        }
      }
      pruneUnusedGraphDocuments(state.project, state.files);
      workshops?.sync();
      if (diskSha) {
        lastSyncedDiskSha256 = diskSha;
        if (state.activeMeta) state.activeMeta.sha256 = diskSha;
      }

      if (!hasUnsavedLocalEdits && !fromSaveConflict) {
        lastSyncedProjectSnap = structuredClone(state.project);
        lastSavedDocsKey = computeProjectDocsKey(state.project);
        setSaveBadge('saved');
      } else {
        // Keep base aligned with disk so the pending save reflects only user's local diff
        lastSyncedProjectSnap = structuredClone(diskProj);
      }

      const req = sessionData?.request;
      const wasCompleted = Boolean(req?.status === 'completed' && req.projectId === state.project.id);
      if (wasCompleted) {
        await fetch('/api/session/ack', {method: 'POST'}).catch(() => {});
        updateLockStateFromRequest(null);
      } else if (sessionData && 'request' in sessionData) {
        updateLockStateFromRequest(req || null);
      }

      const totalMerged = mergedAutoSplit + mergedDesignCount + mergedViewCount + mergedBlenderCount + mergedMeshCount + mergedLive2DCount;
      nameInput.value = state.project.name || nameInput.value;
      canvasCtrl.clearBlobUrls();
      canvasCtrl.render();
      canvasCtrl.refreshOpenPreview?.();
      if (addedNodeCount > 0 || totalMerged > 0) {
        requestAnimationFrame(() => canvasCtrl.resolveOverlaps?.({fit: addedNodeCount > 0}));
        if (addedNodeCount > 0 || totalMerged > mergedLive2DCount) void viewportCtrl.sync();
        if (addedNodeCount > 0 || mergedLive2DCount > 0) syncViewport2D();
      }

      if (totalMerged > 0 || addedNodeCount > 0 || wasCompleted) {
        const toastMsg = mergedLive2DCount > 0
          ? tr('🎭 2.5D 资源已同步至画布，可在「2.5D 皮套」中预览。', '🎭 2.5D assets synced. Preview them in the 2.5D Live2D tab.')
          : mergedAutoSplit > 0
          ? tr(`✨ 自动拆件规划已完成并热同步到画布（新增 ${addedNodeCount} 个下游节点）！`, `✨ Auto-Split BOM synced to canvas (${addedNodeCount} new downstream nodes)!`)
          : mergedBlenderCount > 0
            ? tr('🧊 BlenderMCP 建模与打分结果已自动热刷新回画布与 3D 视口！', '🧊 BlenderMCP mesh & score report hot-reloaded to canvas & 3D viewport!')
            : mergedMeshCount > 0
              ? tr('🧊 Agent 回写的 3D 部件网格已自动热刷新到画布！', '🧊 Agent 3D mesh write-back synced to canvas!')
              : mergedDesignCount > 0 && mergedViewCount === 0
                ? tr('✨ 拆分件/细化稿已自动热刷新！请检视并点击「✓ 确认定稿」以解锁下游多视图。', '✨ Part split/refinement hot-reloaded! Inspect and confirm to unlock multi-views.')
                : tr('✨ AI 新生成资源已自动热刷新并无损合并回画布！', '✨ New AI assets hot-reloaded & merged seamlessly!');
        showToast(toastMsg, 5000);
      }

      if (!fromSaveConflict && !switchingProject && hasUnsavedLocalEdits) {
        void flushSaveNow().catch(reportError);
      }
      return true;
    } catch (err) {
      console.warn('External disk sync warning:', err);
      return false;
    } finally {
      externalSyncPromise = null;
    }
  })();
  return externalSyncPromise;
}

// A completed HTTP request alone does not mean the local project contains
// the result. Hold pending edits and queued dispatches until a confirmed read.
async function syncAgentResult() {
  waitingForAgentSync = true;
  if (externalSyncPromise) await externalSyncPromise;
  const data = await fetch('/api/session', {cache: 'no-store'})
    .then(res => res.ok ? res.json() : null).catch(() => null);
  const synced = data?.active?.id === state.project.id && await syncExternalDiskChangesFromServer({sessionData: data});
  waitingForAgentSync = !synced;
  await agyUiCtrl?.refreshSessions?.();
  if (!synced) {
    setSaveBadge('idle', tr('等待工程同步', 'Waiting for project sync'));
    showToast(tr('暂未读取到最新工程。将自动重试同步，已排队的任务会继续等待。',
      'Could not read the latest project. Sync will retry before queued jobs start.'), 5000);
  } else if (draftPending || hasUnsavedLocalEdits) {
    setSaveBadge('idle', tr('等待合并本地修改', 'Waiting to merge edits'));
  }
  return synced;
}

async function handleSessionSnapshot(data) {
  if (switchingProject || !data || typeof data !== 'object') return;
  if (data.active && data.active.id !== state.project.id) return;
  if (data.active) state.activeMeta = data.active;
  const req = data.request;
  const incomingSha = String(data.active?.sha256 || '').trim().toLowerCase();
  const diskChanged = Boolean(
    data.active?.id === state.project.id &&
    incomingSha &&
    lastSyncedDiskSha256 &&
    incomingSha !== lastSyncedDiskSha256
  );
  const reqCompleted = Boolean(req?.status === 'completed' && req.projectId === state.project.id);

  const retryResult = waitingForAgentSync && !viewsRequestInFlight && !externalSyncPromise && data.active?.id === state.project.id;
  if ((diskChanged || reqCompleted || retryResult) && !savingPromise) {
    const synced = await syncExternalDiskChangesFromServer({sessionData: data});
    if (retryResult && synced) {
      waitingForAgentSync = false;
      canvasCtrl.render();
    } else if (reqCompleted && !synced && !viewsRequestInFlight) {
      waitingForAgentSync = true;
    }
    return;
  }
  if ('request' in data) {
    const wasLocked = state.lockState.active;
    updateLockStateFromRequest(req || null);
    // On cancel/unlock, flush the staged revision as soon as the host releases
    // it. Completed jobs follow the verified disk merge path above.
    if (wasLocked && !isModelingBusy() && hasUnsavedLocalEdits && !savingPromise && !externalSyncPromise) {
      await flushSaveNow().catch(reportError);
    }
  }
}

let pollBusy = false;
async function pollSessionStatus() {
  if (pollBusy) return;
  pollBusy = true;
  try {
    // A dropped completion event can leave a stale "running" snapshot. Only
    // ask again while the renderer has no in-flight job of its own.
    if (!viewsRequestInFlight && backgroundProductionActive()) {
      // A stage approval can resume work without a foreground chat request.
      await agyUiCtrl.refreshMasterStatus();
      if (!backgroundProductionActive()) waitingForAgentSync=true;
    }
    if (!viewsRequestInFlight && agyUiCtrl?.getSessionsState?.()?.running) {
      const sessions = await agyUiCtrl.refreshSessions({withMasterStatus: false});
      // A stopped background session can still have written to disk. Close the
      // gap between refreshing the AI session and reading the finished archive.
      if (sessions && !sessions.running) waitingForAgentSync = true;
    }
    const res = await fetch('/api/session', {cache: 'no-store'});
    if (!res.ok) return;
    const data = await res.json();
    await handleSessionSnapshot(data);
  } catch {
    // ignore transient offline
  } finally {
    pollBusy = false;
  }
}

let sessionEventSource = null;
function connectSessionEvents() {
  if (typeof EventSource === 'undefined' || sessionEventSource) return;
  try {
    sessionEventSource = new EventSource('/api/session/events');
    sessionEventSource.onmessage = ev => {
      try {
        const data = JSON.parse(ev.data);
        void handleSessionSnapshot(data);
      } catch {
        // ignore malformed ping/event
      }
    };
  } catch {
    sessionEventSource = null;
  }
}

window.addEventListener('beforeunload', () => {
  try { sessionEventSource?.close(); } catch {}
  sessionEventSource = null;
});

setInterval(() => {
  if (isModelingBusy() || document.visibilityState !== 'hidden') {
    void pollSessionStatus();
  }
}, 2200);

window.addEventListener('focus', () => {
  void pollSessionStatus();
});
document.addEventListener('visibilitychange', () => {
  if (document.visibilityState === 'visible') {
    void pollSessionStatus();
  }
});

async function buildSlimTripoInputArchive(project, filesMap, targetNodeId) {
  const slimProj = structuredClone(project);
  const slimFiles = new Map(filesMap);
  const g = ensureNodeGraph(slimProj);
  const targetNode = getNode(g, targetNodeId);
  const keepMeshNodeId = targetNode?.type === 'tripo_retexture'
    ? (incomingEdges(g, targetNode.id, 'mesh')[0]?.fromNode || null)
    : null;
  for (const n of g.nodes) {
    if (!isMeshNodeType(n.type)) continue;
    if (n.id === keepMeshNodeId) {
      const cands = n.data?.candidates || [];
      const sel = cands.find(c => c.id === n.data?.selectedId) || cands[0] || null;
      n.data.candidates = sel ? [sel] : [];
    } else if (n.data) {
      n.data.candidates = [];
    }
  }
  pruneUnusedGraphDocuments(slimProj, slimFiles);
  return packProject(slimProj, slimFiles);
}

async function mergeReturnedMeshArchiveIntoState(nodeId, retBytes, token) {
  const {project: retProj, files: retFiles} = await unpackProject(retBytes);
  requireCurrentProject(token, retProj);
  const retMeshNode = getNode(ensureNodeGraph(retProj), nodeId);
  const liveMeshNode = getNode(ensureNodeGraph(state.project), nodeId);
  if (retMeshNode && liveMeshNode) {
    markEdited();
    liveMeshNode.data.candidates = structuredClone(retMeshNode.data.candidates || []);
    liveMeshNode.data.selectedId = retMeshNode.data.selectedId;
    liveMeshNode.data.completedStamp = retMeshNode.data.completedStamp;
    liveMeshNode.data.runtimeStatus = '';
    const existingPaths = new Set((state.project.documents || []).map(d => d.path));
    for (const c of liveMeshNode.data.candidates) {
      const allRefs = [c, ...(c.resources || [])];
      for (const ref of allRefs) {
        if (ref?.path && retFiles.has(ref.path)) {
          state.files.set(ref.path, retFiles.get(ref.path));
          if (!existingPaths.has(ref.path)) {
            state.project.documents ??= [];
            state.project.documents.push({path: ref.path, sha256: ref.sha256});
            existingPaths.add(ref.path);
          }
        }
      }
    }
    if (retProj.placements?.[nodeId]) {
      state.project.placements ??= {};
      state.project.placements[nodeId] ??= structuredClone(retProj.placements[nodeId]);
    }
  }
}

let agyUiCtrl = null;

function openSettingsModal() {
  const pathText = document.querySelector('#settingsProjectPathText');
  if (pathText) {
    pathText.textContent = state.activeMeta?.path || tr('尚未写入磁盘', 'Not saved to disk yet');
  }
  window.dispatchEvent(new CustomEvent('morphogem-refresh-settings'));
  settingsDlg?.showModal?.();
}

async function runLocalLookdevOp(nodeId, endpoint, busyZh, busyEn, onSuccessToast) {
  const g = ensureNodeGraph(state.project);
  const node = getNode(g, nodeId);
  if (!node) return;
  const token = projectToken();
  node.data.runtimeStatus = tr(busyZh, busyEn);
  canvasCtrl.render();
  try {
    await flushSaveNow();
    requireCurrentProject(token);
    pruneUnusedGraphDocuments(state.project, state.files);
    const packed = await packProject(state.project, state.files);
    const res = await fetch(endpoint, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/octet-stream',
        'X-Node-Id': nodeId,
      },
      body: packed.bytes,
    });
    if (!res.ok) {
      const errObj = await res.json().catch(() => ({}));
      throw Error(errObj.error || `Local Blender operation failed (${res.status})`);
    }
    const sumHdr = res.headers.get('X-Lookdev-Summary');
    const summary = sumHdr ? JSON.parse(decodeURIComponent(sumHdr)) : null;
    const retBytes = new Uint8Array(await res.arrayBuffer());
    const {project: retProj, files: retFiles} = await unpackProject(retBytes);
    requireCurrentProject(token, retProj);
    markEdited();
    state.project = retProj;
    state.files = retFiles;
    canvasCtrl.clearBlobUrls();
    canvasCtrl.render();
    void viewportCtrl.sync();
    await flushSaveNow();
    onSuccessToast?.(summary);
  } catch (err) {
    node.data.runtimeStatus = '';
    canvasCtrl.render();
    showToast(err?.message || String(err), 5200);
  }
}


// Hash generated documents off-project. An edit or switch during an async operation
// must not leave partial Live2D assets in the active project or its next autosave.
function stageLive2DDocuments() {
  const staged = {documents: []};
  const files = new Map();
  return {
    register: (...args) => registerGraphDocument(staged, files, ...args),
    publish(token) {
      requireCurrentProject(token);
      markEdited();
      (state.project.documents ??= []).push(...staged.documents);
      for (const [path, bytes] of files) state.files.set(path, bytes);
    },
  };
}

function hasLive2DInput(graph, node) {
  const conn = connectedLive2DRigNode(graph, node.id);
  return Boolean(conn?.sourceNode?.data?.image?.sha256 || conn?.layersNode?.data?.masterImage?.sha256 || conn?.layersNode?.data?.layers?.length);
}

// --- Initialize Viewport & Node Canvas ---
const hooks = {
  get: () => ({project: state.project, files: state.files}),
  changed: () => {
    nameInput.value = state.project.name || '';
    scheduleSave();
  },
  workshopMode: mode => {
    workshops?.modeChanged(mode);
    workshopAssistant?.modeChanged(mode);
  },
  confirmEachStage: readStageConfirmation,
  commit: async (nextProject, nextFiles) => {
    requireCurrentProject({id: nextProject?.id, revision: projectRevision});
    markEdited();
    state.project = nextProject;
    state.files = nextFiles;
    nameInput.value = state.project.name || '';
    canvasCtrl?.clearBlobUrls?.();
    canvasCtrl?.render?.();
    void viewportCtrl?.sync?.();
    syncViewport2D();
    await flushSaveNow();
    void agyUiCtrl?.refreshSessions?.();
  },
  toast: (msg, ms) => showToast(msg, ms),
  download: (blob, filename) => triggerDownload(blob, filename),
  openSettings: () => openSettingsModal(),
  openAiConfig: () => openAiSettings(),
  openAutoProduction: () => showProductionDialog({get:hooks.get,toast:showToast,settings:openAiSettings,loadOptions:readProductionOptions,
    saveInput:(file,type)=>canvasCtrl.saveAgentInput(file,type),pending:()=>canvasCtrl.agentInputPending(),
    start:options=>hooks.runAgyMaster(options)}),
  openAgyDrawer: (stageId = null) => agyUiCtrl?.openDrawer?.(stageId),
  showAgentFlow: visible => canvasCtrl?.showAgentFlow?.(visible),
  syncMasterMode: visible => agyUiCtrl?.syncMasterMode(visible),
  refreshAgentFlow: () => canvasCtrl?.refreshAgentFlow?.(),
  generateLowPoly: async ({id,checkpointId,sha256}) => {
    if (switchingProject || viewsRequestInFlight || state.lockState.active) throw Error(tr('请等待当前任务结束','Wait for the active task'));
    const token = projectToken();
    viewsRequestInFlight = true;
    try {
      if (savingPromise || saveTimer || hasUnsavedLocalEdits) await flushSaveNow(true);
      requireCurrentProject(token);
      const res = await fetch('/api/agy/low-poly',{
        method:'POST', headers:{'Content-Type':'application/json'},
        body:JSON.stringify({projectId:state.project.id,candidateId:id,checkpointId,sha256}),
      });
      const data = await res.json();
      if (!res.ok) throw Error(data.error || 'Low-poly build failed');
      await syncExternalDiskChangesFromServer();
      showToast(tr(`低模已生成：${data.faces} 面，高模已保留。`,`Low model: ${data.faces} faces. High model retained.`));
    } finally {
      viewsRequestInFlight = false;
      canvasCtrl?.render?.();
    }
  },
  refineAgent: async ({message,...refinement}) => {
    if (switchingProject || viewsRequestInFlight || refinement.projectId !== state.project.id) {
      throw Error(tr('请等待当前任务结束并确认项目。','Finish the active task and check the project.'));
    }
    const token = projectToken();
    if (savingPromise || saveTimer || hasUnsavedLocalEdits) await flushSaveNow();
    requireCurrentProject(token);
    if (!message.trim()) throw Error(tr('请填写改进意见','Enter feedback'));
    return hooks.runAgyMaster({userMessage:message,blenderAgent:true,refinement});
  },
  toggleAgyDrawer: (stageId = null) => agyUiCtrl?.toggleDrawer?.(stageId),
  onBackToCanvas: () => canvasCtrl.setWorkspaceMode('canvas'),
  onOpenLive2DGraph: () => canvasCtrl.openLive2DGraph(),
  syncViewportMeshes: () => {
    if (document.body.classList.contains('viewport-3d-active')) {
      void viewportCtrl?.sync?.();
    }
  },
  onEnterViewport: () => {
    viewportCtrl?.setActive?.(true);
    viewportCtrl?.resize?.();
    void viewportCtrl?.sync?.();
  },
  onLeaveViewport: () => {
    viewportCtrl?.setActive?.(false);
  },
  onEnterViewport2D: () => syncViewport2D(),
  onLeaveViewport2D: () => viewport2DCtrl?.pause(),
  ...createLive2DOperations({
    get: () => ({project: state.project, files: state.files}),
    isSwitching: () => switchingProject, download: triggerDownload, toast: showToast,
    changed: () => { hooks.changed(); canvasCtrl.render(); syncViewport2D(); },
  }),
  exportLive2DPsd: async () => hooks.exportLive2DAssets(''),
  capture3DMultiView: async () => {
    let token = projectToken();
    const captured = await viewportCtrl.captureOrthographic25DBundle({size: 768, yawDeg: 22, pitchDeg: 16});
    requireCurrentProject(token);
    const g = ensureNodeGraph(state.project);
    const {layersNode, rigNode} = connectedLive2DRigNode(g) || {};
    const charId = (layersNode?.params?.characterId || state.project.name || 'morphogem-3d')
      .toLowerCase()
      .replace(/[^a-z0-9-]+/g, '-')
      .replace(/^-+|-+$/g, '') || 'morphogem-3d';

    const res = await fetch('/api/node-graph/live2d/build-morph', {
      method: 'POST',
      headers: {'Content-Type': 'application/json'},
      body: JSON.stringify({
        characterId: charId,
        bbox: 'auto',
        meshGrid: '18x22',
        views: captured.views,
        normalMap: captured.normalMap,
        depthMap: captured.depthMap,
        baseImage: captured.views.front,
      }),
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok || !data.ok) {
      throw Error(data.error || `3D->2.5D morph build failed (${res.status})`);
    }
    requireCurrentProject(token);

    const b64ToBytes = b64 => {
      const clean = String(b64 || '').replace(/^data:[^;]+;base64,/, '');
      const bin = atob(clean);
      const out = new Uint8Array(bin.length);
      for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
      return out;
    };
    const bytesToImg = bytes => new Promise((resolve, reject) => {
      const url = URL.createObjectURL(new Blob([bytes], {type: 'image/png'}));
      const img = new Image();
      img.onload = () => { URL.revokeObjectURL(url); resolve(img); };
      img.onerror = () => { URL.revokeObjectURL(url); reject(Error('Failed to decode captured PNG')); };
      img.src = url;
    });

    // Persist generated head_morph.json, views, and lighting maps into project nodes if present
    if (layersNode || rigNode) {
      const docs = stageLive2DDocuments();
      const hmBytes = new TextEncoder().encode(JSON.stringify(data.headMorph, null, 2));
      const hmDoc = await docs.register('head_morph.json', hmBytes, `live2d-morph-${rigNode?.id || layersNode.id}`);
      const viewDocs = {};
      let lighting = null;
      if (layersNode) {
        for (const [key, b64] of Object.entries(data.views || {})) {
          viewDocs[key] = await docs.register(`head_${key}.png`, b64ToBytes(b64), `live2d-mv-${key}`);
        }
        if (data.lighting?.normalMap) {
          const normalDoc = await docs.register('normal_map.png', b64ToBytes(data.lighting.normalMap), 'live2d-normal');
          const specularDoc = data.lighting.specularMask
            ? await docs.register('specular_mask.png', b64ToBytes(data.lighting.specularMask), 'live2d-spec') : null;
          const depthDoc = data.lighting.depthMapBase
            ? await docs.register('depth_base.png', b64ToBytes(data.lighting.depthMapBase), 'live2d-depth') : null;
          lighting = {normalDoc, specularDoc, depthDoc, depthMapDoc: depthDoc};
        }
      }
      docs.publish(token);
      if (layersNode) {
        layersNode.data.multiView = {headMorphDoc: hmDoc, viewDocs};
        if (lighting) layersNode.data.lighting = lighting;
      }
      if (rigNode) rigNode.data.headMorphDoc = hmDoc;
      token = projectToken();
      canvasCtrl?.render?.();
      await flushSaveNow();
      requireCurrentProject(token);
      if (rigNode?.data?.rigDoc) {
        return null; // let viewport-2d.mjs syncFromProject() reload the full project rig with new multi-view + lighting!
      }
    }

    // If the project has no full 2.5D rig yet, synthesize an instant live 2.5D rig directly from the 3D multi-view capture!
    const sz = captured.width || 768;
    const frontBytes = b64ToBytes(captured.views.front);
    const frontImg = await bytesToImg(frontBytes);
    const headMorphImages = {front: frontImg};
    for (const [vk, vb64] of Object.entries(data.views || {})) {
      headMorphImages[vk] = await bytesToImg(b64ToBytes(vb64));
    }
    const normalMapImage = data.lighting?.normalMap ? await bytesToImg(b64ToBytes(data.lighting.normalMap)) : null;
    const specularMaskImage = data.lighting?.specularMask ? await bytesToImg(b64ToBytes(data.lighting.specularMask)) : null;
    const depthMapImage = data.lighting?.depthMapBase ? await bytesToImg(b64ToBytes(data.lighting.depthMapBase)) : null;
    const {MultiViewHeadMorph} = await import('./live2d/head-morph.mjs');
    requireCurrentProject(token);
    const instantMorphData = {
      ...data.headMorph,
      boneId: 'head',
      bakedLayers: ['body_3d_capture'],
      overlayLayers: [],
    };
    const headMorph = new MultiViewHeadMorph(instantMorphData);

    const instantRig = {
      version: '1.0',
      characterId: charId,
      name: `${state.project.name || 'Character'} · 3D→2.5D`,
      subtitle: tr('由 3D 视口零漂移正交采样 + 光流生成', 'Captured from 3D viewport via zero-drift orthographic flow'),
      canvas: {width: sz, height: sz},
      bones: [
        {
          id: 'root',
          name: 'Root',
          parentId: null,
          pivot: {x: sz * 0.5, y: sz * 0.85},
          bindings: [
            {param: 'ParamBreath', property: 'breatheExpand', inputRange: [0, 1], outputRange: [0, 0.025], easing: 'smooth'},
          ],
        },
        {
          id: 'head',
          name: 'Head',
          parentId: 'root',
          pivot: {x: sz * 0.5, y: sz * 0.5},
          bindings: [
            {param: 'ParamAngleX', property: 'perspectiveX', inputRange: [-30, 30], outputRange: [-0.65, 0.65], easing: 'linear'},
            {param: 'ParamAngleY', property: 'perspectiveY', inputRange: [-30, 30], outputRange: [-0.55, 0.55], easing: 'linear'},
            {param: 'ParamAngleZ', property: 'rotation', inputRange: [-30, 30], outputRange: [-14, 14], easing: 'linear'},
          ],
        },
      ],
      layers: [
        {
          id: 'body_3d_capture',
          cubismId: 'ArtMeshBody3DCapture',
          name: tr('3D 采样主体', '3D Captured Subject'),
          group: 'Body',
          src: 'layers/body_3d_capture.png',
          zIndex: 10,
          depth: 0,
          bbox: {x: 0, y: 0, width: sz, height: sz},
          pivot: {x: sz * 0.5, y: sz * 0.5},
          boneId: 'head',
          meshGrid: [16, 16],
          defaultVisible: true,
          bindings: [],
        },
      ],
      parameters: [
        {id: 'ParamAngleX', name: 'Head Yaw X', group: 'Head', min: -30, max: 30, default: 0, step: 0.5},
        {id: 'ParamAngleY', name: 'Head Pitch Y', group: 'Head', min: -30, max: 30, default: 0, step: 0.5},
        {id: 'ParamAngleZ', name: 'Head Roll Z', group: 'Head', min: -30, max: 30, default: 0, step: 0.5},
        {id: 'ParamBreath', name: 'Breath', group: 'Body', min: 0, max: 1, default: 0, step: 0.01},
      ],
      physics: [],
      expressions: [],
      motions: [
        {
          id: 'idle',
          name: 'Idle',
          duration: 3.6,
          loop: true,
          category: 'idle',
          keyframes: [
            {time: 0, params: {ParamBreath: 0, ParamAngleZ: -1.5}},
            {time: 1.8, params: {ParamBreath: 1, ParamAngleZ: 1.5}},
            {time: 3.6, params: {ParamBreath: 0, ParamAngleZ: -1.5}},
          ],
        },
      ],
    };
    return {
      rig: instantRig,
      layerImages: new Map([['body_3d_capture', frontImg]]),
      headMorph,
      headMorphImages,
      normalMapImage,
      specularMaskImage,
      depthMapImage,
      isDemo: false,
      sourceLabel: instantRig.name,
    };
  },
  session: () => ({
    getNodeLockState: () => state.lockState,
    isModelingBusy,
    canDispatchLive2D: () => !switchingProject && !isModelingBusy() && !externalSyncPromise &&
      !savingPromise && !draftPending && !hasUnsavedLocalEdits,
    isRequestingViews: () => viewsRequestInFlight,
    reopenPromptDialog: () => {
      if (agyUiCtrl) {
        agyUiCtrl.openDrawer('master');
      } else if (state.lastPromptText) {
        promptTextarea.value = state.lastPromptText;
        promptDlg.showModal();
      } else {
        void hooks.runAgyMaster({
          intentStage: state.lockState?.stage || null,
          targetNodeIds: Array.isArray(state.lockState.targetNodeIds) && state.lockState.targetNodeIds.length
            ? state.lockState.targetNodeIds
            : null,
        });
      }
    },
    cancelActiveRequest: async () => {
      await fetch('/api/agy/stop', {method: 'POST'}).catch(() => {});
      await fetch('/api/session/cancel', {method: 'POST'}).catch(() => {});
      updateLockStateFromRequest(null);
      if (promptDlg.open) promptDlg.close();
      void agyUiCtrl?.refreshSessions?.();
      showToast(tr('⏹ 已停止当前 AI 任务并解除节点锁定', '⏹ Stopped active AI task & unlocked'));
    },
    unlockNodes: async (nodeIds = []) => {
      try {
        const res = await fetch('/api/session/unlock-nodes', {
          method: 'POST',
          headers: {'Content-Type': 'application/json; charset=utf-8'},
          body: JSON.stringify({nodeIds}),
        });
        const data = await res.json().catch(() => ({}));
        updateLockStateFromRequest(data.request || null);
        if (!data.request && promptDlg.open) promptDlg.close();
        showToast(
          nodeIds.length === 1
            ? tr('🔓 已解锁该节点，现在可自由编辑或重新派发', '🔓 Node unlocked!')
            : tr(`🔓 已解锁 ${nodeIds.length || '全部'} 个节点`, `🔓 Unlocked ${nodeIds.length || 'all'} nodes!`)
        );
      } catch {
        updateLockStateFromRequest(null);
      }
    },
  }),
  stopAgyRun: async () => {
    await fetch('/api/agy/stop', {method: 'POST'}).catch(() => {});
    await fetch('/api/session/cancel', {method: 'POST'}).catch(() => {});
    updateLockStateFromRequest(null);
    void agyUiCtrl?.refreshSessions?.();
    showToast(tr('⏹ 已停止当前 AI 任务并解除锁定', '⏹ Stopped active AI run & unlocked'));
  },
  runAgyMaster: async ({
    intentStage = null,
    targetNodeIds = null,
    userMessage = '',
    blenderAgent = false,
    refinement = null,
    autoProduction = null,
    resumeTaskId = null,
    expectedProjectId = null,
    forceNewSession = false,
    goalMode = undefined,
    maxGoalRounds = undefined,
    freshWorkers = undefined,
  } = {}) => {
    if (isModelingBusy()) {
      if (refinement) throw Error(tr('已有任务正在运行','A task is already running'));
      showToast(tr('主控会话正在执行调度，请稍候或先点击停止', 'Master Studio session is already running.'));
      return;
    }
    viewsRequestInFlight = true;
    canvasCtrl?.render?.();
    let dispatched = false;
    try {
      await pollSessionStatus();
      const validIntent = AGY_STAGE_IDS.includes(intentStage) ? intentStage : null;
      const trimmedMsg = String(userMessage || '').trim();
      let includesLive2D = false;

      // Skip strict gate checks during freeform chat or explicit pending-task resume
      if (!trimmedMsg && !resumeTaskId) {
        const g = ensureNodeGraph(state.project);
        const selection = selectAgyStageExecution(g, targetNodeIds, validIntent);
        includesLive2D = selection.targets.some(t => isLive2DNodeType(t.type));
        if (!validIntent && selection.awaitConfirm && selection.pendingConfirmNodes?.length) {
          showToast(
            tr(
              `⏳ 还有 ${selection.pendingConfirmNodes.length} 个拆分件待确认定稿！请先点击节点上的「✓ 确认此拆分件定稿」后再派发多视图。`,
              `⏳ ${selection.pendingConfirmNodes.length} split part(s) await confirmation before dispatching views.`
            ),
            5200
          );
          return;
        }
        if (selection.stage === 'views') {
          const blocked = selection.targets.find(t => {
            if (t.type !== 'part_views' && t.type !== 'balance_views') return false;
            const se = incomingEdges(g, t.id, 'source')[0];
            const up = se ? getNode(g, se.fromNode) : null;
            return up?.type === 'part_design' && (!up.data?.image?.sha256 || (up.params?.requireConfirm && !up.data?.confirmed));
          });
          if (blocked) {
            const se = incomingEdges(g, blocked.id, 'source')[0];
            const up = se ? getNode(g, se.fromNode) : null;
            const needsConfirmOnly = Boolean(up?.data?.image?.sha256 && up?.params?.requireConfirm && !up.data?.confirmed);
            showToast(
              needsConfirmOnly
                ? tr(
                    `请先在「${up?.params?.partName || up?.id}」卡片点击「✓ 确认此拆分件定稿」后再派发做视图！`,
                    `Click "Confirm Part Design" on "${up?.params?.partName || up?.id}" before dispatching views!`
                  )
                : tr(
                    `请先完成上游拆分件节点「${up?.params?.partName || up?.id}」，再派发「${blocked.params?.partName || blocked.id}」！`,
                    `Complete upstream Part Design node "${up?.params?.partName || up?.id}" before dispatching "${blocked.params?.partName || blocked.id}"!`
                  ),
              5200
            );
            return;
          }
        }
        const srcNode = g.nodes.find(n => n.type === 'source_image');
        const allTargetsSelfReady = selection.stage === 'scoring' || selection.subStage === 'clay_assembly' || (
          selection.targets.length > 0 && selection.targets.every(t => {
            if (t.type === 'blender_model' || t.type === 'model_scorer' || t.type === 'clay_assembly' || t.type === 'tripo_retexture') {
              const pv = resolveUpstreamViewsNode(g, t.id);
              return Boolean(t.type === 'clay_assembly' || (pv && GRAPH_VIEWS_4.every(k => pv.data?.views?.[k]?.sha256)));
            }
            if (t.type === 'part_design' && t.data?.image?.sha256) return true;
            if (isLive2DNodeType(t.type)) return hasLive2DInput(g, t);
            const se = incomingEdges(g, t.id, 'source')[0];
            const up = se ? getNode(g, se.fromNode) : null;
            return Boolean(up?.data?.image?.sha256);
          })
        );
        if (!srcNode?.data?.image?.sha256 && !allTargetsSelfReady) {
          showToast(tr('请先在左侧「主立绘」节点上传一张角色或物件原画！', 'Please upload a Source Concept Image on the canvas first!'));
          return;
        }
      }

      const useBlenderAgent = blenderAgent !== false && (trimmedMsg !== '' || Boolean(resumeTaskId)) && intentStage == null && targetNodeIds == null;
      const effGoalMode = typeof goalMode === 'boolean' ? goalMode : true;
      const effMaxRounds = Number(maxGoalRounds || 12) || 12;
      const effFreshWorkers = typeof freshWorkers === 'boolean' ? freshWorkers : true;

      if (refinement) canvasCtrl?.showAgentFlow?.(true);
      agyUiCtrl?.openDrawer?.('master');
      setSaveBadge('saving', tr('综合建模流程执行中…', 'Hybrid pipeline running...'));
      let packed;
      if (autoProduction) {
        if (!useBlenderAgent || switchingProject || autoProduction.projectId!==state.project.id || canvasCtrl.agentInputPending())
          throw Error(tr('请等图片保存后在当前工程重新开始。','Wait for images to save and start in the current project.'));
        if (savingPromise || saveTimer || hasUnsavedLocalEdits) await flushSaveNow(true);
        if (switchingProject || hasUnsavedLocalEdits || autoProduction.projectId!==state.project.id)
          throw Error(tr('当前工程已变更，请重新打开全自动建模。','Project changed. Reopen automatic modeling.'));
      } else if (resumeTaskId) {
        if (!useBlenderAgent || (expectedProjectId && state.project?.id && expectedProjectId !== state.project.id) || switchingProject || hasUnsavedLocalEdits) {
          throw Error(tr('工程或待续任务已变更，请重新发送指令。', 'Project or pending task changed; please resend your message.'));
        }
      } else if (!refinement) {
        pruneUnusedGraphDocuments(state.project, state.files);
        const revision = projectRevision;
        packed = await packProject(state.project, state.files);
        hasUnsavedLocalEdits = revision !== projectRevision;
        lastSavedDocsKey = computeProjectDocsKey(packed.project);
        recordSyncedSnapshot(packed.project);
      } else if (!useBlenderAgent || refinement.projectId !== state.project.id || switchingProject || hasUnsavedLocalEdits) {
        throw Error(tr('工程已更改，请重新选择版本。','Project changed. Select the version again.'));
      }

      const headers = {
        'Content-Type': 'application/octet-stream',
        'X-Locale': getLocale(),
        'X-Goal-Mode': effGoalMode ? '1' : '0',
        'X-Goal-Max-Rounds': String(effMaxRounds),
      };
      if (!useBlenderAgent) headers['X-Fresh-Workers'] = effFreshWorkers ? '1' : '0';
      if (validIntent) headers['X-Intent-Stage'] = validIntent;
      if (Array.isArray(targetNodeIds) && targetNodeIds.length) {
        headers['X-Target-Nodes'] = targetNodeIds.join(',');
      }
      if (trimmedMsg) headers['X-User-Message'] = encodeURIComponent(trimmedMsg);
      if (useBlenderAgent) headers['x-blender-agent'] = '1';
      if (forceNewSession) headers['X-Force-New'] = '1';

      dispatched = true;
      const res = await fetch('/api/agy/master/run', autoProduction ? {
        method:'POST',headers:{'Content-Type':'application/json'},
        body:JSON.stringify({autoProduction,userMessage:trimmedMsg,blenderAgent:true,locale:getLocale(),goalMode:true,forceNewSession:true}),
      } : resumeTaskId ? {
        method: 'POST',
        headers: {'Content-Type': 'application/json'},
        body: JSON.stringify({resumeTaskId, blenderAgent: true, locale: getLocale(), goalMode: effGoalMode, ...(maxGoalRounds && {maxGoalRounds:effMaxRounds})}),
      } : refinement ? {
        method:'POST',headers:{'Content-Type':'application/json'},
        body:JSON.stringify({refinement,userMessage:trimmedMsg,blenderAgent:true,locale:getLocale(),goalMode:true,maxGoalRounds:effMaxRounds}),
      } : {method: 'POST', headers, body: packed.bytes});
      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        if (!refinement && res.status === 400 && data.code === 'AGY_NOT_FOUND') {
          showToast(tr('未检测到可用的 agy CLI，请在设置中配置或扫描 agy 路径！', 'agy CLI not found; please configure or scan it in Settings!'), 5200);
          void openAiSettings();
          return;
        }
        throw Error(data.error || `Master agy run failed (${res.status})`);
      }

      if (data.session?.lastPrompt) state.lastPromptText = data.session.lastPrompt;
      if (!await syncAgentResult()) return;
      const rounds = data.goalRoundsRan || 1;
      const status = data.goalStatus || 'completed';
      if (status === 'tripo_auth_required') {
        showToast(tr('🔑 Tripo 未登录或需要验证，已暂停当前流程。请切至顶部「Tripo」工作区登录后继续，或在配置中切回本地 Blender 上色。', '🔑 Tripo sign-in required; paused. Sign in on the Tripo tab to resume, or switch to local Blender coloring in settings.'), 7500);
        return;
      }
      const statuses = {
        completed: includesLive2D
          ? tr(`✓ 流程已完成（共 ${rounds} 轮），可在「2.5D 皮套」预览。`, `✓ Pipeline completed in ${rounds} round(s). Preview in 2.5D Live2D.`)
          : tr(`✓ 综合流程已完成（共 ${rounds} 轮），部件已同步至「合并模型」视口`, `✓ Pipeline completed in ${rounds} round(s); parts synced to 3D Assembly`),
        exported: tr('📤 已导出所选检查点（生产流程与选区未变更）', '📤 Exported checkpoints (production state & selection unchanged)'),
        waiting_user: tr('⏸ 已暂停，等待你的回复或确认', '⏸ Paused, waiting for your reply'),
        stalled: tr('⚠ 进展停滞已暂停，请查看对话详情', '⚠ Progress stalled; check conversation details'),
        max_rounds: tr(`ℹ 已达到 ${rounds} 轮上限，可在对话中继续推进`, `ℹ Reached ${rounds} round limit; continue in chat`),
        runtime_incompatible: tr('⚠ 当前 CLI 尚未完成私有 MCP 与视觉体检，请在对话面板点击「⚡ 一键实测并继续」', '⚠ CLI MCP & vision probe required; click "⚡ Probe CLI & Continue" in chat'),
        single_turn: tr('✓ 本轮已完成', '✓ Turn finished'),
        aborted: tr('⏹ 已停止', '⏹ Stopped'),
        error: tr('✖ 执行失败', '✖ Run failed'),
      };
      showToast(statuses[status] || tr(`✓ 执行完成（状态：${status}）`, `✓ Finished (${status})`), 5000);
    } catch (err) {
      setSaveBadge('idle');
      if (dispatched) await syncAgentResult().catch(reportError);
      showToast(err?.message || String(err), 5200);
      if (refinement) throw err;
    } finally {
      viewsRequestInFlight = false;
      canvasCtrl?.render?.();
    }
  },
  runAgyStage: async (stageId = null, targetNodeIds = null, options = {}) => {
    if (isModelingBusy()) {
      showToast(tr('已有 agy 会话任务正在执行，请稍候或先点击停止', 'An agy session run is already in progress.'));
      return;
    }
    viewsRequestInFlight = true;
    canvasCtrl?.render?.();
    let dispatched = false;
    try {
      await pollSessionStatus();
      const g = ensureNodeGraph(state.project);
      const explicitStage = AGY_STAGE_IDS.includes(stageId) ? stageId : null;
      const selection = selectAgyStageExecution(g, targetNodeIds, explicitStage);

      if (!explicitStage && selection.awaitConfirm && selection.pendingConfirmNodes?.length && !options.userMessage) {
        showToast(
          tr(
            `⏳ 还有 ${selection.pendingConfirmNodes.length} 个拆分件待确认定稿！请先点击节点上的「✓ 确认此拆分件定稿」后再运行多视图。`,
            `⏳ ${selection.pendingConfirmNodes.length} split part(s) await confirmation before generating views.`
          ),
          5200
        );
        return;
      }

      const blockedOnUpstreamDesign = selection.stage === 'views' && !options.userMessage
        ? selection.targets.find(t => {
            if (t.type !== 'part_views' && t.type !== 'balance_views') return false;
            const se = incomingEdges(g, t.id, 'source')[0];
            const up = se ? getNode(g, se.fromNode) : null;
            return up?.type === 'part_design' && (!up.data?.image?.sha256 || (up.params?.requireConfirm && !up.data?.confirmed));
          })
        : null;
      if (blockedOnUpstreamDesign) {
        const se = incomingEdges(g, blockedOnUpstreamDesign.id, 'source')[0];
        const up = se ? getNode(g, se.fromNode) : null;
        const needsConfirmOnly = Boolean(up?.data?.image?.sha256 && up?.params?.requireConfirm && !up?.data?.confirmed);
        showToast(
          needsConfirmOnly
            ? tr(
                `请先在「${up?.params?.partName || up?.id}」卡片点击「✓ 确认此拆分件定稿」后再生成多视图！`,
                `Click "Confirm Part Design" on "${up?.params?.partName || up?.id}" before generating multi-views!`
              )
            : tr(
                `请先完成上游拆分件节点「${up?.params?.partName || up?.id}」的拆件/细化，再生成「${blockedOnUpstreamDesign.params?.partName || blockedOnUpstreamDesign.id}」！`,
                `Complete upstream Part Design node "${up?.params?.partName || up?.id}" before generating "${blockedOnUpstreamDesign.params?.partName || blockedOnUpstreamDesign.id}"!`
              ),
          5200
        );
        return;
      }

      if ((selection.stage === 'clay' || selection.stage === 'uv_coloring') && selection.subStage !== 'clay_assembly' && !options.userMessage) {
        const missingViews = selection.targets.find(t => {
          const pv = resolveUpstreamViewsNode(g, t.id);
          return !(pv && GRAPH_VIEWS_4.every(k => pv.data?.views?.[k]?.sha256));
        });
        if (missingViews) {
          showToast(
            tr('请先在「做视图」会话完成上游 4 张正交视图，再启动 3D 白模/上色展UV会话！', 'Complete upstream 4 orthographic views before starting Clay / UV Coloring session!'),
            4800
          );
          return;
        }
      }

      const srcNode = g.nodes.find(n => n.type === 'source_image');
      const allTargetsSelfReady = selection.stage === 'scoring' || selection.subStage === 'clay_assembly' || Boolean(options.userMessage) || (
        selection.targets.length > 0 && selection.targets.every(t => {
          if (t.type === 'blender_model' || t.type === 'model_scorer' || t.type === 'clay_assembly' || t.type === 'tripo_retexture') {
            const pv = resolveUpstreamViewsNode(g, t.id);
            return Boolean(t.type === 'clay_assembly' || (pv && GRAPH_VIEWS_4.every(k => pv.data?.views?.[k]?.sha256)));
          }
          if (t.type === 'part_design' && t.data?.image?.sha256) return true;
          if (isLive2DNodeType(t.type)) return hasLive2DInput(g, t);
          const se = incomingEdges(g, t.id, 'source')[0];
          const up = se ? getNode(g, se.fromNode) : null;
          return Boolean(up?.data?.image?.sha256);
        })
      );
      if (!srcNode?.data?.image?.sha256 && !allTargetsSelfReady) {
        showToast(tr('请先在左侧「主立绘」节点上传一张角色或物件原画！', 'Please upload a Source Concept Image on the canvas first!'));
        return;
      }

      agyUiCtrl?.openDrawer?.(selection.stage);
      setSaveBadge('saving', tr('正在调度 agy 会话…', 'Launching agy session...'));
      pruneUnusedGraphDocuments(state.project, state.files);
      const revision = projectRevision;
      const packed = await packProject(state.project, state.files);
      hasUnsavedLocalEdits = revision !== projectRevision;
      lastSavedDocsKey = computeProjectDocsKey(packed.project);
      recordSyncedSnapshot(packed.project);

      const headers = {
        'Content-Type': 'application/octet-stream',
        'X-Locale': getLocale(),
        'X-Agy-Stage': selection.stage,
      };
      if (Array.isArray(targetNodeIds) && targetNodeIds.length) {
        headers['X-Target-Nodes'] = targetNodeIds.join(',');
      }
      if (options.userMessage) {
        headers['X-User-Message'] = encodeURIComponent(String(options.userMessage));
      }
      if (options.forceNewSession) {
        headers['X-Force-New'] = '1';
      }

      dispatched = true;
      const res = await fetch('/api/agy/run-stage', {
        method: 'POST',
        headers,
        body: packed.bytes,
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        if (res.status === 400 && data.code === 'AGY_NOT_FOUND') {
          showToast(tr('未检测到可用的 agy CLI，请在设置中配置或扫描 agy 路径！', 'agy CLI not found; please configure or scan it in Settings!'), 5200);
          void openAiSettings();
          return;
        }
        throw Error(data.error || `agy stage run failed (${res.status})`);
      }

      if (data.session?.lastPrompt) {
        state.lastPromptText = data.session.lastPrompt;
      }
      if (!await syncAgentResult()) return;
      showToast(
        tr(`✓ 「${selection.stage}」独立 agy 会话本轮执行完成！`, `✓ [${selection.stage}] isolated agy session finished!`),
        4200
      );
    } catch (err) {
      setSaveBadge('idle');
      if (dispatched) await syncAgentResult().catch(reportError);
      showToast(err?.message || String(err), 5200);
    } finally {
      viewsRequestInFlight = false;
      canvasCtrl?.render?.();
    }
  },
  runAgyClosedLoop: async targetNodeId => {
    if (isModelingBusy()) {
      showToast(tr('已有 agy 会话任务正在执行，请稍候或先点击停止', 'An agy session run is already in progress.'));
      return;
    }
    viewsRequestInFlight = true;
    canvasCtrl?.render?.();
    let dispatched = false;
    try {
      await flushSaveNow(true);
      agyUiCtrl?.openDrawer?.('master');
      setSaveBadge('saving', tr('正在运行每次新会话 Goal 闭环…', 'Running fresh-session closed loop...'));
      dispatched = true;
      const res = await fetch('/api/agy/run-closed-loop', {
        method: 'POST',
        headers: {'Content-Type': 'application/json'},
        body: JSON.stringify({targetNodeId, forceNewSession: true, locale: getLocale()}),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        if (res.status === 400 && data.code === 'AGY_NOT_FOUND') {
          showToast(tr('未检测到可用的 agy CLI，请在设置中配置路径！', 'agy CLI not found; please configure it in Settings!'), 5200);
          void openAiSettings();
          return;
        }
        throw Error(data.error || `Closed loop failed (${res.status})`);
      }
      if (!await syncAgentResult()) return;
      const scoreTrail = Array.isArray(data.history) && data.history.length > 1
        ? data.history.filter(h => h.score != null).map(h => `${h.score}%`).join(' → ')
        : '';
      const trailSuffix = scoreTrail ? ` (${scoreTrail})` : ` (${data.score ?? '-'}%)`;
      showToast(
        data.passed
          ? tr(`🎉 跨会话自动闭环达标（共 ${data.iterations || 1} 轮${trailSuffix}）！`, `🎉 Closed loop passed in ${data.iterations || 1} iteration(s)${trailSuffix}!`)
          : tr(`ℹ️ 闭环执行 ${data.iterations || 1} 轮结束${trailSuffix}`, `ℹ️ Closed loop finished ${data.iterations || 1} iteration(s)${trailSuffix}`),
        5200
      );
    } catch (err) {
      setSaveBadge('idle');
      if (dispatched) await syncAgentResult().catch(reportError);
      showToast(err?.message || String(err), 5200);
    } finally {
      viewsRequestInFlight = false;
      canvasCtrl?.render?.();
    }
  },
  runLocalUvColoring: async modelNodeId => {
    await runLocalLookdevOp(
      modelNodeId,
      '/api/node-graph/run-uv-coloring',
      '正在本机 Blender 执行 UV 展开与 Z-Buffer 多视图投影上色…',
      'Unwrapping UV & projecting 4-view albedo in local Blender...',
      sum => showToast(
        tr(`🎨 本机 UV 展开与 3D 投影上色完成！${sum?.albedoTexture ? `(${sum.albedoTexture})` : ''}`, `🎨 Local UV & projection coloring done! ${sum?.albedoTexture || ''}`),
        4600
      )
    );
  },
  runLocalPbrMaterial: async modelNodeId => {
    await runLocalLookdevOp(
      modelNodeId,
      '/api/node-graph/run-pbr-material',
      '正在本机 Blender 升级 Dual-Scale Colored AO + PBR 材质…',
      'Upgrading Dual-Scale Colored AO + PBR materials in local Blender...',
      sum => showToast(
        tr(`✨ 本机 PBR + 双尺度 AO 材质升级完成（${sum?.upgradedMaterials ?? 0} 个材质）！`, `✨ Local PBR + Dual-Scale AO upgrade complete (${sum?.upgradedMaterials ?? 0} materials)!`),
        4600
      )
    );
  },
  requestGraphViews: async (targetNodeIds = null, options = {}) => {
    return hooks.runAgyMaster({
      intentStage: options?.stage || null,
      targetNodeIds,
      userMessage: options?.userMessage || '',
      forceNewSession: Boolean(options?.forceNewSession),
    });
  },
  sendMasterUserMessage: async message => {
    const plane = agyUiCtrl?.getMasterPlaneState?.();
    if (!plane?.taskId) {
      return hooks.runAgyMaster({userMessage: message, blenderAgent: true});
    }
    if (savingPromise || saveTimer || hasUnsavedLocalEdits) await flushSaveNow();
    const res = await fetch('/api/master/event', {
      method: 'POST',
      headers: {'Content-Type': 'application/json'},
      body: JSON.stringify({
        type: 'UserMessageReceived',
        taskId: plane.taskId,
        message,
        locale: getLocale(),
      }),
    });
    const reply = await res.json().catch(() => ({}));
    if (!res.ok || reply?.ok === false) {
      showToast(reply?.error?.message || reply?.error?.code || `HTTP ${res.status}`, 4600);
      return;
    }
    showToast(tr('✓ 已发送修改指令到当前主控任务', '✓ Sent revision note to active Master task'), 2800);
  },
  runLocalScorer: async scorerNodeId => {
    const g = ensureNodeGraph(state.project);
    const token = projectToken();
    const scNode = getNode(g, scorerNodeId);
    if (!scNode) return;
    scNode.data.runtimeStatus = tr('正在调用本机 Blender 渲染并执行 V2/5D 打分…', 'Rendering & scoring locally with Blender...');
    canvasCtrl.render();
    try {
      await flushSaveNow();
      requireCurrentProject(token);
      pruneUnusedGraphDocuments(state.project, state.files);
      const packed = await packProject(state.project, state.files);
      const res = await fetch('/api/node-graph/run-scorer', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/octet-stream',
          'X-Node-Id': scorerNodeId,
        },
        body: packed.bytes,
      });
      if (!res.ok) {
        const errObj = await res.json().catch(() => ({}));
        throw Error(errObj.error || `本地三维打分失败 (${res.status})`);
      }
      const sumHdr = res.headers.get('X-Score-Summary');
      const summary = sumHdr ? JSON.parse(decodeURIComponent(sumHdr)) : null;
      const retBytes = new Uint8Array(await res.arrayBuffer());
      const {project: retProj, files: retFiles} = await unpackProject(retBytes);
      requireCurrentProject(token, retProj);
      markEdited();
      state.project = retProj;
      state.files = retFiles;
      canvasCtrl.clearBlobUrls();
      canvasCtrl.render();
      void viewportCtrl.sync();
      await flushSaveNow();
      if (summary) {
        showToast(
          summary.passed
            ? tr(`🎯 本机打分达标：${summary.stage} ${summary.score}% ≥ ${summary.targetScore}% ✓（下一阶段：${summary.nextStage}）`, `🎯 Score Passed: ${summary.stage} ${summary.score}% >= ${summary.targetScore}%`)
            : tr(`⚠ 本机打分未达标：${summary.stage} ${summary.score}% < ${summary.targetScore}%（可启动独立打分/跨会话闭环优化）`, `⚠ Below threshold: ${summary.stage} ${summary.score}% < ${summary.targetScore}% (launch agy scoring or closed-loop)`),
          5200
        );
      }
    } catch (err) {
      scNode.data.runtimeStatus = '';
      canvasCtrl.render();
      showToast(err?.message || String(err), 5200);
    }
  },
  fetchTripoAssets: async () => {
    const res = await fetch('/api/node-graph/tripo-assets');
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw Error(data.error || `Failed to query Tripo assets (${res.status})`);
    return data;
  },
  importTripoModelToNode: async (nodeId, modelId, onStatus) => {
    const token = projectToken();
    await flushSaveNow();
    requireCurrentProject(token);
    onStatus?.(nodeId, tr('正在从 Tripo 导出已生成模型…', 'Exporting ready model from Tripo...'));
    const slimPacked = await buildSlimTripoInputArchive(state.project, state.files, nodeId);
    const headers = {
      'Content-Type': 'application/octet-stream',
      'X-Node-Id': nodeId,
    };
    if (modelId) headers['X-Model-Id'] = String(modelId).trim();
    const res = await fetch('/api/node-graph/import-tripo-model', {
      method: 'POST',
      headers,
      body: slimPacked.bytes,
    });
    if (!res.ok) {
      const errObj = await res.json().catch(() => ({}));
      throw Error(errObj.error || `Tripo import failed (${res.status})`);
    }
    const retBytes = new Uint8Array(await res.arrayBuffer());
    await mergeReturnedMeshArchiveIntoState(nodeId, retBytes, token);
    onStatus?.(nodeId, '');
    canvasCtrl.render();
    await flushSaveNow();
    showToast(tr('🎉 已直接从 Tripo 导入模型并接入合体节点（0 积分消耗）！', '🎉 Imported ready 3D model from Tripo (0 credits spent)!'));
  },
  executeTripoNodes: async (nodeIds, onStatus) => {
    let token = projectToken();
    await flushSaveNow();
    for (const nodeId of nodeIds) {
      requireCurrentProject(token);
      onStatus?.(nodeId, tr('正在调用 Tripo 生成 3D…', 'Generating 3D in Tripo...'));
      const slimPacked = await buildSlimTripoInputArchive(state.project, state.files, nodeId);
      const res = await fetch('/api/node-graph/run-tripo', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/octet-stream',
          'X-Node-Id': nodeId,
        },
        body: slimPacked.bytes,
      });
      if (!res.ok) {
        const errObj = await res.json().catch(() => ({}));
        throw Error(errObj.error || `Tripo generation failed (${res.status})`);
      }
      const retBytes = new Uint8Array(await res.arrayBuffer());
      await mergeReturnedMeshArchiveIntoState(nodeId, retBytes, token);
      token = projectToken();
      onStatus?.(nodeId, '');
      canvasCtrl.render();
      await flushSaveNow();
    }
    showToast(tr('🎉 Tripo 3D 部件网格生成并入库完成！可切换至 3D 视口对位。', '🎉 Tripo 3D part meshes generated! Switch to 3D Viewport to assemble.'));
  },
  exportGraphAssets: async (assemblyNodeId = '') => {
    try {
      const g = ensureNodeGraph(state.project);
      const asm = assemblyNodeId ? getNode(g, assemblyNodeId) : g.nodes.find(n => n.type === 'assembly_export');
      showToast(tr('⏳ 正在调用 Blender 合并所有部件并导出 FBX / GLB / Blend…', '⏳ Running Blender to merge & export FBX / GLB / Blend...'), 10000);
      await flushSaveNow();
      const packed = await packProject(state.project, state.files);
      const res = await fetch('/api/node-graph/export', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/octet-stream',
          ...(asm?.id ? {'X-Assembly-Node': asm.id} : {}),
        },
        body: packed.bytes,
      });
      if (!res.ok) {
        const err = await res.json().catch(() => ({}));
        throw Error(err.error || `Export failed (${res.status})`);
      }
      const zipBlob = await res.blob();
      const safeName = (state.project.name || 'character').replace(/[\\/:*?"<>|\x00-\x1f]+/g, '_').trim() || 'character';
      triggerDownload(zipBlob, `${safeName}-assets.zip`);
      if (asm) {
        markEdited();
        asm.data.exportRecord = {
          exportedAt: new Date().toISOString(),
          sourceStamp: nodeInputStamp(g, asm.id),
        };
        canvasCtrl.render();
        await flushSaveNow();
      }
      showToast(tr(`✓ 已成功导出合并资产包 ${safeName}-assets.zip！`, `✓ Exported merged package ${safeName}-assets.zip!`));
    } catch (err) {
      showToast(err.message || String(err), 5200);
    }
  },
  exportNodeCandidate: async ({nodeId, candidateId = '', formats = ['fbx', 'glb'], label = ''} = {}) => {
    try {
      const g = ensureNodeGraph(state.project);
      const targetNode = getNode(g, nodeId);
      const meshNode = targetNode?.data?.candidates?.length ? targetNode : resolveUpstreamMeshNode(g, nodeId);
      const cands = Array.isArray(meshNode?.data?.candidates) ? meshNode.data.candidates : [];
      if (!meshNode || !cands.length) {
        throw Error(tr('当前节点尚未生成可导出的 3D 模型', 'No generated 3D mesh candidate on this node yet'));
      }
      const cand = (candidateId && cands.find(c => c.id === candidateId))
        || cands.find(c => c.id === meshNode.data?.selectedId)
        || cands[0];
      const meshBytes = cand?.path ? state.files.get(cand.path) : null;
      if (!meshBytes || !meshBytes.byteLength) {
        throw Error(tr('找不到该版本的本地模型数据，请重新加载工程', 'Local mesh binary missing for this candidate'));
      }
      const cleanFormats = [...new Set((Array.isArray(formats) ? formats : ['fbx', 'glb']).filter(f => f === 'fbx' || f === 'glb'))];
      if (!cleanFormats.length) throw Error(tr('请至少选择 FBX 或 GLB 格式', 'Choose at least FBX or GLB'));
      const fmtLabel = cleanFormats.map(f => f.toUpperCase()).join(' + ');
      showToast(tr(`⏳ 正在导出节点模型 (${fmtLabel})…`, `⏳ Exporting node model (${fmtLabel})…`), 12000);

      const glbSrc = isGlbPayload(meshBytes, cand.path);
      const entries = Object.create(null);
      entries[glbSrc ? 'model.glb' : 'model.fbx'] = meshBytes instanceof Uint8Array ? meshBytes : new Uint8Array(meshBytes);
      const seenTex = new Set();
      for (const r of cand.resources || []) {
        const rawBytes = r?.path ? state.files.get(r.path) : null;
        if (!rawBytes || !rawBytes.byteLength) continue;
        const base = String(r.filename || r.path).split(/[\\/]/).pop();
        if (!base || !/\.(png|jpe?g|webp|tga)$/i.test(base) || seenTex.has(base.toLowerCase())) continue;
        seenTex.add(base.toLowerCase());
        entries[base] = rawBytes instanceof Uint8Array ? rawBytes : new Uint8Array(rawBytes);
      }
      const pvNode = resolveUpstreamViewsNode(g, meshNode.id);
      const baseTitle = label || cand.partName || cand.partId || pvNode?.params?.partName || meshNode.params?.partName || meshNode.params?.title || state.project.name || 'model';
      const stageTag = cand.stage || meshNode.params?.stage || '';
      const stem = [baseTitle, stageTag, cand.version ? `v${cand.version}` : ''].filter(Boolean).join('_');
      const archiveBytes = zipStoreBytes(entries);
      const headers = {
        'Content-Type': 'application/zip',
        'X-Export-Name': encodeURIComponent(stem),
        'X-Export-Formats': cleanFormats.join(','),
        ...(state.project?.id ? {'X-Project-Id': state.project.id} : {}),
        ...(cand.sha256 ? {'X-Export-Sha256': cand.sha256} : {}),
      };
      const res = await fetch('/api/node-graph/export-node', {method: 'POST', headers, body: archiveBytes});
      if (!res.ok) {
        const err = await res.json().catch(() => ({}));
        throw Error(err.error || `Export failed (${res.status})`);
      }
      const blob = await res.blob();
      const filename = parseDownloadFilename(res, `${stem}.${cleanFormats.length === 1 ? cleanFormats[0] : 'zip'}`);
      const exportDir = decodeURIComponent(res.headers.get('x-export-dir') || '');
      triggerDownload(blob, filename);
      showToast(
        exportDir
          ? tr(`✓ 已导出 ${filename}（同步保存至 ${exportDir}）`, `✓ Exported ${filename} (saved to ${exportDir})`)
          : tr(`✓ 已导出 ${filename}`, `✓ Exported ${filename}`),
        4800
      );
      return {filename, exportDir, count: Number(res.headers.get('x-export-count') || 1)};
    } catch (err) {
      showToast(err?.message || String(err), 5200);
      throw err;
    }
  },
  isRigExporting: () => rigExportInFlight,
  exportRiggedAssets: async (assemblyNodeId = '', onRigged = null) => {
    if (rigExportInFlight) {
      return;
    }
    rigExportInFlight = true;
    const startedAt = Date.now();
    const fmtElapsed = () => {
      const sec = Math.max(0, Math.floor((Date.now() - startedAt) / 1000));
      const m = String(Math.floor(sec / 60)).padStart(2, '0');
      const s = String(sec % 60).padStart(2, '0');
      return `${m}:${s}`;
    };
    const updateRigProgress = () => {
      const elapsed = fmtElapsed();
      setSaveBadge('saving', tr(`🦴 VRM 绑骨中 ${elapsed}`, `🦴 Rigging ${elapsed}`));
      showToast(
        tr(
          `🦴 正在执行 VRM 人形绑骨并将独立头发挂回头部骨骼（预计 2~5 分钟，请勿重复点击 · 已用时 ${elapsed}）…`,
          `🦴 Running VRM Humanoid auto-rig & attaching hair to Head bone (typically 2–5 min, please wait · ${elapsed})...`
        ),
        0
      );
    };

    const syncVpRigBtn = () => {
      const vpBtn = document.querySelector('#vpExportRiggedBtn');
      if (!vpBtn) return;
      vpBtn.disabled = rigExportInFlight;
      vpBtn.textContent = rigExportInFlight
        ? tr('⏳ VRM 绑骨进行中（预计 2~5 分钟）…', '⏳ VRM Auto-Rigging in progress (2–5 min)...')
        : tr('🦴 一键 VRM 绑骨并挂回独立头发 (FBX + GLB + Blend)', '🦴 1-Click VRM Auto-Rig + Head-Bound Hair (FBX + GLB + Blend)');
    };

    let elapsedTimer = null;
    const stopProgress = () => {
      if (elapsedTimer) {
        clearInterval(elapsedTimer);
        elapsedTimer = null;
      }
    };
    try {
      const g = ensureNodeGraph(state.project);
      const asm = assemblyNodeId ? getNode(g, assemblyNodeId) : g.nodes.find(n => n.type === 'assembly_export');
      canvasCtrl?.render?.();
      syncVpRigBtn();
      updateRigProgress();
      elapsedTimer = setInterval(updateRigProgress, 1000);

      await flushSaveNow();
      const packed = await packProject(state.project, state.files);
      const res = await fetch('/api/node-graph/export-rigged', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/octet-stream',
          ...(asm?.id ? {'X-Assembly-Node': asm.id} : {}),
        },
        body: packed.bytes,
      });
      if (!res.ok) {
        const err = await res.json().catch(() => ({}));
        throw Error(err.error || `VRM Rig export failed (${res.status})`);
      }
      const rigEngine = res.headers.get('X-Rig-Engine') || 'offline';
      const rawReason = res.headers.get('X-Rig-Fallback-Reason') || '';
      const fallbackReason = rawReason ? decodeURIComponent(rawReason) : '';
      const zipBlob = await res.blob();
      stopProgress();
      const safeName = (state.project.name || 'character').replace(/[\\/:*?"<>|\x00-\x1f]+/g, '_').trim() || 'character';
      triggerDownload(zipBlob, `${safeName}-vrm-rigged.zip`);
      if (typeof onRigged === 'function') void onRigged(zipBlob);
      if (rigEngine === 'offline' && !fallbackReason) {
        showToast(tr(`✓ 已使用本地 Blender 完成 VRM 绑骨并导出 ${safeName}-vrm-rigged.zip。`,
          `✓ Local Blender rigging complete. Exported ${safeName}-vrm-rigged.zip.`));
      } else if (rigEngine === 'offline') {
        const msgZh = `⚠ Tripo 云端绑骨未就绪${fallbackReason ? `（${fallbackReason}）` : ''}，已自动切换为【本地离线 VRM 绑骨】并导出 ${safeName}-vrm-rigged.zip。`;
        const msgEn = `⚠ Tripo cloud rigging unavailable${fallbackReason ? ` (${fallbackReason})` : ''}; fell back to local offline VRM auto-rig and exported ${safeName}-vrm-rigged.zip.`;
        showToast(tr(msgZh, msgEn), 9500);
      } else {
        showToast(tr(`✓ 已通过 Tripo 云端完成 VRM 绑骨并挂回独立头发，导出 ${safeName}-vrm-rigged.zip！`, `✓ Rigged via Tripo cloud VRM & re-attached hair: ${safeName}-vrm-rigged.zip!`));
      }
    } catch (err) {
      stopProgress();
      showToast(err.message || String(err), 6000);
    } finally {
      stopProgress();
      rigExportInFlight = false;
      if (!hasUnsavedLocalEdits) setSaveBadge('saved');
      syncVpRigBtn();
      canvasCtrl?.render?.();
    }
  },
};

const viewportCtrl = initViewport3D(hooks);
let viewport2DCtrl = null;
let desktopTabHidden = false;

// Allocate the second WebGL context only on demand. A native Tripo tab can
// obscure the studio without changing either the DOM workspace or document.hidden.
function syncViewport2D() {
  if (desktopTabHidden || document.hidden || !document.body.classList?.contains('viewport-2d-active')) {
    viewport2DCtrl?.pause();
    return;
  }
  viewport2DCtrl ??= initViewport2D(hooks);
  viewport2DCtrl.resume(); // also resizes the stage
  void viewport2DCtrl.sync().catch(reportError);
}

document.addEventListener('visibilitychange', syncViewport2D);
const canvasCtrl = initNodeCanvas(hooks);
agyUiCtrl = initAgySessionsUI(hooks);
window.addEventListener('morphogem-agy-settings-changed', event => {
  void agyUiCtrl?.refreshStatus?.(event.detail?.status);
});

// --- Bilingual UI Application (`zh-CN` & `en` ONLY) ---
function applyLocaleToDOM() {
  const loc = getLocale();
  const isEnglish = loc === 'en';
  document.documentElement.lang = loc;
  document.title = isEnglish
    ? 'MorphoGem — Node-Based 2D-to-3D Character Studio'
    : 'MorphoGem — 节点式 3D 角色工坊';

  localeSwitchBtn.textContent = isEnglish ? '🌐 EN' : '🌐 中文';

  for (const [key, [zh, en]] of Object.entries(UI_STRINGS)) {
    for (const el of document.querySelectorAll(`[data-i18n="${key}"]`)) {
      el.textContent = isEnglish ? en : zh;
    }
  }

  for (const btn of document.querySelectorAll('.lang-choice[data-set-lang]')) {
    btn.classList.toggle('active', btn.dataset.setLang === loc);
  }

  // Translate dynamic workspace switcher & key Node Canvas toolbar / menu controls
  const wsCanvasBtn = document.querySelector('.workspace-mode-btn[data-ws-mode="canvas"]');
  const wsVpBtn = document.querySelector('.workspace-mode-btn[data-ws-mode="viewport"]');
  const wsVp2DBtn = document.querySelector('.workspace-mode-btn[data-ws-mode="viewport2d"]');
  if (wsCanvasBtn) wsCanvasBtn.textContent = isEnglish ? '🕸️ Node Graph' : '🕸️ 节点连线';
  if (wsVpBtn) wsVpBtn.textContent = isEnglish ? '🧊 Merge Models' : '🧊 合并模型';
  if (wsVp2DBtn) wsVp2DBtn.textContent = isEnglish ? '🎭 2.5D Live2D' : '🎭 Live2D · 2.5D 皮套';

  const setTxt = (sel, zh, en) => {
    const el = document.querySelector(sel);
    if (el) el.textContent = isEnglish ? en : zh;
  };
  setTxt('#ngApplyTemplate', '↻', '↻');
  setTxt('#ngSaveTemplate .bl-menu-label', '💾 将当前画布/选区存为模板…', '💾 Save Canvas / Selection as Template...');
  setTxt('#ngSaveBranch .bl-menu-label', '🌿 将选中节点存为分支预设…', '🌿 Save Selected as Branch...');
  setTxt('#ngManagePresets .bl-menu-label', '⚙ 管理模板与分支预设…', '⚙ Manage Templates & Presets...');
  setTxt('#ngDeleteSelected .bl-menu-label', '🗑 删除选中节点', '🗑 Delete Selected Nodes');
  setTxt('#ngUndoBtn .bl-menu-label', '↩ 撤销', '↩ Undo');
  setTxt('#ngRedoBtn .bl-menu-label', '↪ 重做', '↪ Redo');
  setTxt('#ngModsBtn .bl-menu-label', '🧩 社区 Mod 扩展…', '🧩 Community Mods...');
  setTxt('#ngFitCanvas', '适应视图', 'Fit View');
  setTxt('#ngAutoLayoutBtn', '📐 整理', '📐 Layout');
  setTxt('#ngGalleryBtn', '🖼️ 效果总览', '🖼️ Gallery');
  setTxt('#ngMenuAutoLayout .bl-menu-label', '📐 自动整理节点排版', '📐 Auto-Layout Nodes');
  setTxt('#ngMenuToggleCompact .bl-menu-label', '👁️ 切换紧凑看图模式', '👁️ Toggle Compact Preview');
  setTxt('#ngInspectAllViewsBtn .bl-menu-label', '🔍 全图多视图总览', '🔍 All-Views Matrix');
  setTxt('#ngExportViewsBtn .bl-menu-label', '📤 导出部件多视图 (.zip)…', '📤 Export Part Views (.zip)...');
  setTxt('#ngBlenderMcpBtn', '🔧 本地引擎', '🔧 Local Engines');
  setTxt('#ngAgySessionsBtn', '🧠 AI 主控会话', '🧠 Master AI');
  setTxt('#ngRunAllTripo .bl-menu-label', '▶ 批量运行旧版 Tripo 节点', '▶ Batch Run Tripo Nodes');
  canvasCtrl?.render?.();
  setTxt(
    '#ngFooterHint',
    '左键拖拽空白：框选节点（Shift 加选 / Ctrl 减选）· 右键节点或选区：存模板/存分支/添加/删除 · 中键或右键拖拽：平移画布 · Space / Shift+A 快速添加',
    'Left-Drag Empty: Box Select (Shift Add / Ctrl Remove) · Right-Click: Save Template/Branch/Add · Middle/Right-Drag: Pan · Space / Shift+A: Quick Add'
  );
  const quickBtn = document.querySelector('#ngQuickAddBtn');
  if (quickBtn) {
    quickBtn.innerHTML = isEnglish
      ? '+ Add <span class="ng-kbd">Shift+A</span>'
      : '+ 添加 <span class="ng-kbd">Shift+A</span>';
  }

  viewportCtrl.refreshLabels(); // The 2.5D viewport subscribes to locale changes when mounted.
}

onLocaleChange(() => applyLocaleToDOM());
localeSwitchBtn.onclick = () => {
  setLocale(getLocale() === 'en' ? 'zh-CN' : 'en');
};
document.querySelectorAll('.lang-choice[data-set-lang]').forEach(btn => {
  btn.onclick = () => setLocale(btn.dataset.setLang);
});

// --- Blender-Style Topbar Dropdown Menu Controller ---
const blMenus = [...document.querySelectorAll('.bl-menu')];
function closeAllBlMenus() {
  for (const m of blMenus) {
    m.classList.remove('open');
    m.querySelector('.bl-menu-trigger')?.setAttribute('aria-expanded', 'false');
  }
}
for (const menu of blMenus) {
  const trigger = menu.querySelector('.bl-menu-trigger');
  if (!trigger) continue;
  trigger.addEventListener('click', ev => {
    ev.stopPropagation();
    const willOpen = !menu.classList.contains('open');
    closeAllBlMenus();
    if (willOpen) {
      menu.classList.add('open');
      trigger.setAttribute('aria-expanded', 'true');
    }
  });
  menu.addEventListener('mouseenter', () => {
    if (blMenus.some(m => m.classList.contains('open')) && !menu.classList.contains('open')) {
      closeAllBlMenus();
      menu.classList.add('open');
      trigger.setAttribute('aria-expanded', 'true');
    }
  });
  menu.querySelector('.bl-menu-dropdown')?.addEventListener('click', ev => {
    if (ev.target.closest('button.bl-menu-item, label.bl-menu-item')) {
      setTimeout(closeAllBlMenus, 0);
    }
  });
}
document.addEventListener('pointerdown', ev => {
  if (!ev.target.closest('.bl-menubar')) closeAllBlMenus();
});
document.addEventListener('keydown', ev => {
  if (ev.key === 'Escape') closeAllBlMenus();
  const mod = ev.ctrlKey || ev.metaKey;
  if (!mod) return;
  const tag = document.activeElement?.tagName;
  const typing = tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT';
  if (ev.key.toLowerCase() === 's') {
    ev.preventDefault();
    if (ev.shiftKey) {
      document.querySelector('#downloadMgemBtn')?.click();
    } else {
      void saveManually();
    }
  } else if (!typing && ev.key.toLowerCase() === 'o') {
    ev.preventDefault();
    document.querySelector('#openProjectInput')?.click();
  }
});

async function saveManually() {
  if (switchingProject) return;
  try {
    await flushSaveNow();
    if (draftPending || hasUnsavedLocalEdits) return;
    showToast(tr('✓ 工程已保存', '✓ Project saved'), 1800);
  } catch (err) {
    reportError(err);
  }
}

document.querySelector('#blQuickSaveBtn')?.addEventListener('click', saveManually);
document.querySelector('#blExportMergedMenuBtn')?.addEventListener('click', () => {
  void hooks.exportGraphAssets('');
});
document.querySelector('#blPrefsMenuItem')?.addEventListener('click', () => {
  document.querySelector('#openSettingsBtn')?.click();
});

// --- Electron Desktop Bridge Integration (Row 2 Unified Topbar) ---
if (window.morphogemDesktop) {
  const desktopBridge = window.morphogemDesktop;
  if (desktopBridge.projectLibrary) {
    const url = new URL(location.href);
    url.searchParams.delete('lang');
    url.searchParams.delete('recent');
    history.replaceState(null, '', url);
    desktopBridge.setLocale(getLocale());
    onLocaleChange(locale => desktopBridge.setLocale(locale));
    initProjectFolders(desktopBridge, async id => {
      const busy = () => isModelingBusy() || rigExportInFlight;
      const wait = tr('请等当前任务或保存完成后再切换。', 'Wait for tasks and saves to finish before switching.');
      if (switchingProject || busy()) throw Error(wait);
      switchingProject = true;
      document.body.inert = true;
      try {
        if (externalSyncPromise) await externalSyncPromise;
        if (savingPromise || saveTimer || hasUnsavedLocalEdits || stagingDraft || draftPending) await flushSaveNow();
        if (busy() || hasUnsavedLocalEdits || draftPending || stagingDraft) throw Error(wait);
        return await desktopBridge.projectLibrary('select', id, recentDlg.open);
      } finally {
        document.body.inert = false;
        switchingProject = false;
      }
    });
  }
  const desktopDirsGroup = document.querySelector('#blDesktopDirsGroup');
  if (desktopDirsGroup) desktopDirsGroup.hidden = false;

  document.querySelector('#blOpenProjectsDirBtn')?.addEventListener('click', () => desktopBridge.openProjectsDir?.());
  document.querySelector('#blOpenExportsDirBtn')?.addEventListener('click', () => desktopBridge.openDownloadsDir?.());
  document.querySelector('#blChooseExportsDirBtn')?.addEventListener('click', () => desktopBridge.chooseDownloadsDir?.());
  document.querySelector('#blOpenModsDirBtn')?.addEventListener('click', () => desktopBridge.openModsDir?.());
  document.querySelector('#blCopyMcpConfigBtn')?.addEventListener('click', openAiSettings);

  desktopBridge.onWorkspaceMode?.(mode => {
    canvasCtrl.setWorkspaceMode(mode === 'viewport' || mode === 'viewport2d' ? mode : 'canvas');
  });

  const blenderTopBtn = document.querySelector('#topDesktopBlenderBtn');
  const updateTopBtn = document.querySelector('#topDesktopUpdateBtn');
  let lastDesktopState = null;

  function renderDesktopTopbarState(st) {
    if (!st) return;
    lastDesktopState = st;
    const hidden = st.activeTab === 'tripo';
    viewportCtrl?.setDesktopHidden?.(hidden);
    if (desktopTabHidden !== hidden) {
      desktopTabHidden = hidden;
      syncViewport2D();
    }
    if (blenderTopBtn) {
      blenderTopBtn.hidden = false;
      if (st.blenderFound) {
        blenderTopBtn.className = 'bl-top-pill ok';
        blenderTopBtn.textContent = '✓ Blender';
        blenderTopBtn.title = `Blender: ${st.blenderPath || ''}（点击更换）`;
      } else {
        blenderTopBtn.className = 'bl-top-pill warn';
        blenderTopBtn.textContent = '⚠ Blender';
        blenderTopBtn.title = '点击配置本机 blender.exe 路径';
      }
    }
    if (updateTopBtn) {
      const u = st.update || {status: 'idle'};
      updateTopBtn.hidden = false;
      updateTopBtn.className = 'bl-top-pill';
      if (u.status === 'checking') {
        updateTopBtn.textContent = '检查中…';
      } else if (u.status === 'available') {
        updateTopBtn.className = 'bl-top-pill update-avail';
        updateTopBtn.textContent = `⬇ v${u.version}`;
        updateTopBtn.title = `发现新版本 v${u.version}，点击下载`;
      } else if (u.status === 'downloading') {
        updateTopBtn.className = 'bl-top-pill update-avail';
        updateTopBtn.textContent = `⬇ ${Math.round(u.percent || 0)}%`;
      } else if (u.status === 'downloaded') {
        updateTopBtn.className = 'bl-top-pill update-ready';
        updateTopBtn.textContent = `🚀 安装 v${u.version}`;
        updateTopBtn.title = '点击立即重启安装更新';
      } else {
        updateTopBtn.hidden = true;
      }
    }
    const wsTripoBtn = document.querySelector('#wsTabTripo');
    if (wsTripoBtn) {
      wsTripoBtn.classList.toggle('alert', Boolean(st.tripoBlocked));
      const dot = wsTripoBtn.querySelector('.ws-tripo-dot');
      if (dot) dot.className = `ws-tripo-dot ${st.tripoBlocked ? 'warn' : st.tripoReady ? 'ok' : ''}`;
      const lbl = wsTripoBtn.querySelector('.ws-tripo-label');
      if (lbl) {
        lbl.textContent = Number.isInteger(st.tripoCredits) ? `Tripo · ${st.tripoCredits}` : 'Tripo';
      }
    }
  }

  blenderTopBtn?.addEventListener('click', () => desktopBridge.chooseBlenderExe?.());
  updateTopBtn?.addEventListener('click', () => {
    const st = lastDesktopState?.update?.status;
    if (st === 'available') desktopBridge.downloadUpdate?.();
    else if (st === 'downloaded') desktopBridge.quitAndInstallUpdate?.();
    else desktopBridge.checkUpdates?.();
  });

  desktopBridge.onState?.(renderDesktopTopbarState);
  desktopBridge.getState?.().then(renderDesktopTopbarState).catch(() => {});
}

// --- Header Controls ---
nameInput.onchange = () => {
  const nextName = nameInput.value.trim() || tr('新角色', 'New Character');
  state.project.name = nextName;
  nameInput.value = nextName;
  scheduleSave();
};

// Serialize changes of the server's active archive. Never publish the destination
// until both the old project's final write and the new session are confirmed.
async function switchProject(load, successMessage, {fresh = false, recent = false} = {}) {
  if (switchingProject) return;
  if (isModelingBusy()) {
    showToast(tr('请先结束当前 AI 任务再切换工程', 'Finish the active AI task before switching projects'));
    return;
  }
  switchingProject = true;
  document.body.inert = true;
  try {
    if (externalSyncPromise) await externalSyncPromise;
    if (savingPromise || saveTimer || hasUnsavedLocalEdits) await flushSaveNow();
    const token = projectToken();
    const {project, files, active} = await load();
    if (token.revision !== projectRevision || hasUnsavedLocalEdits) {
      throw Error(tr('工程发生更改，已取消切换', 'Project changed; switch cancelled'));
    }
    projectRevision++;
    state.project = project;
    state.files = files;
    state.activeMeta = active;
    lastSyncedDiskSha256 = '';
    lastSavedDocsKey = computeProjectDocsKey(project);
    recordSyncedSnapshot(project, active.sha256);
    updateLockStateFromRequest(null);
    nameInput.value = project.name;
    workshops?.reset();
    workshopAssistant?.reset();
    canvasCtrl.clearBlobUrls();
    if (fresh) canvasCtrl.setWorkspaceMode('canvas');
    canvasCtrl.render();
    canvasCtrl.fitCanvas();
    void viewportCtrl.sync();
    viewport2DCtrl?.destroy();
    viewport2DCtrl = null;
    syncViewport2D();
    void agyUiCtrl?.refreshSessions?.();
    if (project.projectGroupId || project.skillSnapshot?.length) {
      void fetch('/api/project-skills', {
        method: 'POST',
        headers: {'Content-Type': 'application/json'},
        body: JSON.stringify({
          action: 'check-project',
          projectGroupId: project.projectGroupId || '',
          skillSnapshot: Array.isArray(project.skillSnapshot) ? project.skillSnapshot : [],
        }),
      })
        .then(r => (r.ok ? r.json() : null))
        .then(chk => {
          if (chk && (!chk.groupExists || chk.missingSkills?.length)) {
            showToast(
              tr(
                `📦 该工程关联了项目组「${project.projectGroupId || 'team'}」（缺 ${chk.missingSkills?.length || 0} 条规范快照），可在「社区 Mod 扩展 → 项目组 Skill 规范」导入对应 .mgmod 包。`,
                `📦 Project uses group "${project.projectGroupId || 'team'}" (${chk.missingSkills?.length || 0} skill snapshot(s) missing). Import its .mgmod in Mods → Project-Group Skills.`
              ),
              6800
            );
          }
        })
        .catch(() => {});
    }
    if (recent) recentDlg.close();
    setSaveBadge('saved');
    showToast(successMessage(project));
  } catch (err) {
    reportError(err);
  } finally {
    document.body.inert = false;
    switchingProject = false;
  }
}

document.querySelector('#newProjectBtn').onclick = () => switchProject(async () => {
  const project = createNewProject({locale: getLocale(), preset: 'blender_mcp_auto_pipeline'});
  const files = new Map();
  const packed = await packProject(project, files);
  const res = await fetch('/api/session/save', {
    method: 'PUT', headers: {'Content-Type': 'application/octet-stream'}, body: packed.bytes,
  });
  return {project, files, active: await readSessionResult(res, project.id)};
}, () => tr('✓ 已创建全新 BlenderMCP 闭环建模工程', '✓ Created new BlenderMCP closed-loop project'), {fresh: true});

document.querySelector('#openProjectInput').onchange = async ev => {
  const file = ev.target.files?.[0];
  ev.target.value = '';
  if (!file) return;
  return switchProject(async () => {
    const ab = await file.arrayBuffer();
    const {project, files} = await unpackProject(ab);
    const res = await fetch('/api/session/open', {
      method: 'POST',
      headers: {'Content-Type': 'application/octet-stream'},
      body: new Uint8Array(ab),
    });
    return {project, files, active: await readSessionResult(res, project.id)};
  }, project => tr(`✓ 已载入项目「${project.name}」`, `✓ Opened project "${project.name}"`));
};

document.querySelector('#downloadMgemBtn').onclick = async () => {
  try {
    pruneUnusedGraphDocuments(state.project, state.files);
    const packed = await packProject(state.project, state.files);
    const safe = (state.project.name || 'character').replace(/[\\/:*?"<>|\x00-\x1f]+/g, '_').trim() || 'character';
    triggerDownload(packed.blob, `${safe}.mgem`);
    showToast(tr(`✓ 已导出工程文件 ${safe}.mgem`, `✓ Exported ${safe}.mgem`));
  } catch (err) {
    showToast(err.message || String(err));
  }
};

// --- Recent Projects Modal ---
async function openRecentProjectsModal() {
  const listEl = document.querySelector('#recentProjectsList');
  const dirHint = document.querySelector('#recentDirHint');
  listEl.innerHTML = `<div style="color:#94a3b8;padding:12px">${tr('正在读取…', 'Loading...')}</div>`;
  recentDlg.showModal();

  try {
    const res = await fetch('/api/session/projects');
    const data = await res.json();
    if (!res.ok) throw Error(data.error || tr('无法读取工程目录', 'Cannot read the project folder'));
    dirHint.textContent = `${tr('存储目录', 'Projects Directory')}: ${data.directory || ''}`;
    listEl.innerHTML = '';
    const items = data.projects || [];
    if (!items.length) {
      listEl.innerHTML = `<div style="color:#64748b;padding:14px">${tr('暂无历史保存记录', 'No saved projects yet')}</div>`;
      return;
    }
    for (const item of items) {
      const row = document.createElement('div');
      const current = state.activeMeta?.path ? item.path === state.activeMeta.path : item.id === state.project.id;
      row.className = `recent-proj-row${current ? ' current' : ''}`;
      const infoDiv = document.createElement('div');
      const kb = Math.max(1, Math.round((item.sizeBytes || 0) / 1024));
      const timeStr = new Date(item.updatedAt).toLocaleString();
      const title = document.createElement('strong');
      title.textContent = item.name;
      const folder = document.createElement('div');
      folder.className = 'small-note';
      folder.textContent = item.folderName;
      const meta = document.createElement('div');
      meta.className = 'small-note';
      meta.textContent = `${item.nodeCount} ${tr('节点', 'nodes')} · ${item.meshCount} ${tr('个3D网格', 'meshes')} · ${kb} KB · ${timeStr}`;
      infoDiv.append(title, folder, meta);
      const openBtn = document.createElement('button');
      openBtn.type = 'button';
      openBtn.className = current ? 'ng-btn' : 'ng-btn primary';
      openBtn.textContent = current ? tr('当前项目', 'Current') : tr('载入', 'Open');
      openBtn.disabled = current;
      openBtn.onclick = () => switchProject(async () => {
        const sw = await fetch('/api/session/open-recent', {
          method: 'POST',
          headers: {'Content-Type': 'application/json'},
          body: JSON.stringify({path: item.path}),
        });
        const active = await readSessionResult(sw, item.id);
        const fileRes = await fetch('/api/session/file', {cache: 'no-store'});
        if (!fileRes.ok) throw Error(tr(`读取工程失败 (${fileRes.status})`, `Cannot read project (${fileRes.status})`));
        const {project, files} = await unpackProject(await fileRes.arrayBuffer());
        if (project.id !== active.id) throw Error(tr('工程 ID 不匹配', 'Project ID mismatch'));
        active.sha256 = fileRes.headers.get('X-Project-Sha256') || active.sha256;
        return {project, files, active};
      }, project => tr(`✓ 已切换至项目「${project.name}」`, `✓ Switched to "${project.name}"`), {recent: true});
      row.append(infoDiv, openBtn);
      listEl.append(row);
    }
  } catch (err) {
    listEl.textContent = err.message;
  }
}

document.querySelector('#recentProjectsBtn').onclick = () => void openRecentProjectsModal();
document.querySelector('#closeRecentBtn').onclick = () => recentDlg.close();
document.querySelector('#closeRecentFooterBtn').onclick = () => recentDlg.close();

// --- Settings Dialog ---
async function openAiSettings() {
  try {
    const {openAiConfig} = await import('./ai-config.mjs');
    await openAiConfig();
  } catch (err) { showToast(err.message || 'AI configuration unavailable'); }
}
document.querySelector('#openAiConfigBtn').onclick = openAiSettings;
document.querySelector('#openSettingsBtn').onclick = () => {
  openSettingsModal();
};
document.querySelector('#closeSettingsBtn').onclick = () => settingsDlg.close();
document.querySelector('#closeSettingsFooterBtn').onclick = () => settingsDlg.close();

// --- AI Prompt Modal ---
document.querySelector('#closePromptDialogBtn').onclick = () => promptDlg.close();
document.querySelector('#doneAiPromptBtn').onclick = () => promptDlg.close();
document.querySelector('#copyAiPromptBtn').onclick = async () => {
  try {
    await navigator.clipboard.writeText(promptTextarea.value);
    showToast(tr('✓ 已复制完整指令！', '✓ Prompt copied to clipboard!'));
  } catch {
    promptTextarea.select();
    document.execCommand('copy');
    showToast(tr('✓ 已复制完整指令！', '✓ Prompt copied to clipboard!'));
  }
};
document.querySelector('#cancelAiLockBtn').onclick = () => hooks.session().cancelActiveRequest();

// --- Initial Session Restore ---
workshops = initWorkshops({
  hooks,canvas:canvasCtrl,isSwitching:()=>switchingProject,
  taskState:()=>({busy:isModelingBusy(),lock:state.lockState,rigExportInFlight,draftPending}),
});
workshopAssistant = initWorkshopAssistant({workshops,hooks,modeling:agyUiCtrl});
setInterval(()=>{
  if (draftPending && !isModelingBusy() && !switchingProject && !savingPromise && !externalSyncPromise) {
    void flushSaveNow().catch(reportError);
  }
},1000);
async function bootstrap() {
  applyLocaleToDOM();
  try {
    const res = await fetch('/api/session');
    if (res.ok) {
      const data = await res.json();
      if (data.active?.path) {
        const fRes = await fetch('/api/session/file', {cache: 'no-store'});
        if (fRes.ok) {
          const {project, files} = await unpackProject(await fRes.arrayBuffer());
          state.project = project;
          state.files = files;
          state.activeMeta = data.active;
          hasUnsavedLocalEdits = false;
          lastSavedDocsKey = computeProjectDocsKey(project);
          recordSyncedSnapshot(project, fRes.headers.get('X-Project-Sha256') || data.active?.sha256);
          nameInput.value = project.name;
          updateLockStateFromRequest(data.request);
          canvasCtrl.clearBlobUrls();
          canvasCtrl.render();
          canvasCtrl.fitCanvas();
          setSaveBadge('saved');
          connectSessionEvents();
          return;
        }
      }
    }
  } catch {
    // start fresh
  }
  nameInput.value = state.project.name;
  canvasCtrl.render();
  canvasCtrl.fitCanvas();
  await flushSaveNow().catch(reportError);
  connectSessionEvents();
}

switchingProject = true;
document.body.inert = true;
void bootstrap().then(restoreWorkshopDraft).catch(reportError).finally(() => {
  switchingProject = false;
  document.body.inert = false;
  workshops.reset();
  workshopAssistant.reset();
  if (window.morphogemDesktop?.showRecent) void openRecentProjectsModal();
});
