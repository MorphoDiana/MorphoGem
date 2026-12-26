import {openImageZoom} from './image-zoom.mjs';
import {attachAgentFlow} from './agent-flow-controller.mjs';
import {settingsCard} from './agent-settings-card.mjs';
import {attachReferencePicker,inlineSettings} from './agent-project-inputs.mjs';
import {
  NODE_SPECS,
  GRAPH_VIEWS_6,
  GRAPH_VIEWS_4,
  GRAPH_VIEWS_3,
  BLENDER_MODEL_STAGES,
  shouldUseClayAssemblyStage,
  connectedClayAssemblyParts,
  confirmClayAssemblyAndAdvanceToColoring,
  effectiveThresholdForStage,
  scorerPassed,
  scorerAllStagesPassed,
  splitAuditPassed,
  viewsAuditPassed,
  getViewKeysForNode,
  viewsAuditFresh,
  HEAD_BODY_RATIO_PRESETS,
  PROPORTION_ARCHETYPES,
  createProportionSpecFromArchetype,
  normalizeProportionSpec,
  ensureGraphProportionSpec,
  resolveNumericHeadBodyRatio,
  BUILTIN_BRANCH_PRESETS,
  ensureNodeGraph,
  createNode,
  estimateNodeSize,
  autoLayoutNodeGraph,
  resolveNodeOverlaps,
  isDirectMeshProducerType,
  isMeshNodeType,
  isUpstreamWholeViewsNode,
  isLive2DNodeType,
  isAiPipelineNode,
  resolveUpstreamViewsNode,
  resolveUpstreamBalanceViewsNode,
  resolveUpstreamMeshNode,
  resolveDownstreamScorerNode,
  syncAutoSplitDownstreamBranches,
  createTemplateGraph,
  serializeGraphAsTemplate,
  instantiateGraphFromTemplate,
  extractBranchPreset,
  insertBranchPreset,
  cloneNodesInGraph,
  getNode,
  incomingEdges,
  outgoingEdges,
  canConnectPorts,
  connectPorts,
  disconnectEdge,
  removeNode,
  addPartPipelineBranch,
  nodeInputStamp,
  nodeStatus,
  selectAi2DTargets,
  selectAiPipelineTargets,
  selectAgyStageExecution,
  AGY_SESSION_STAGES,
  connectedAssemblyMeshes,
  connectedLive2DRigNode,
  planLive2DBranch,
  registerGraphDocument,
  pruneUnusedGraphDocuments,
} from './node-graph.mjs';
import {inspectImage, packProject, validateProject, zipStoreBytes, DEFAULT_PROJECT_NAMES} from './mgem-project.mjs';
import {initModAndSystemUI} from './mod-manager-ui.mjs';
import {
  formatProportionSummary,
  renderProportionMannequinRgba,
  drawProportionMannequinToCanvas,
} from './proportion-mannequin.mjs';
import {
  analyzeMaskColorBlocks,
  compositeMaskHighlightRgba,
  friendlyColorName,
  hexToRgb,
} from './mask-color-analyzer.mjs';
import {tr, onLocaleChange, isEn, LIVE2D_MORPHOLOGY_OPTIONS} from './i18n.mjs';
import {createPartModelPreviewController} from './part-model-preview.mjs';
import {createLive2DQueue} from './live2d-workshop.mjs';

const KIND_COLORS = {
  image: '#38bdf8',
  mask: '#f43f5e',
  style: '#c084fc',
  ratio: '#2dd4bf',
  views: '#fbbf24',
  mesh: '#34d399',
  guide: '#818cf8',
  layers2d: '#f472b6',
  rig2d: '#a78bfa',
};

const KIND_LABELS = {
  image: '主设计图',
  mask: 'Mask 遮罩',
  style: '画风参考',
  ratio: '头身比参考',
  views: '四方向视图',
  mesh: '部件 3D 网格',
  guide: '三视图参考尺',
  layers2d: '2.5D 分层图层',
  rig2d: '2.5D 可动皮套模型',
};

const VIEW_LABELS = {front: '正', left: '左', right: '右', back: '背', side: '右', top: '顶', bottom: '底'};
const VIEW_FULL_LABELS = {
  front: ['正面 Front (0°)', 'Front (0°)'],
  left: ['左侧面 Left (<--)', 'Left Profile (<--)'],
  right: ['右侧面 Right (-->)', 'Right Profile (-->)'],
  side: ['右侧面 Side (-->)', 'Right Profile (-->)'],
  back: ['背面 Back (180°)', 'Back (180°)'],
  top: ['顶视图 Top (俯视·正朝下↓)', 'Top Ortho (Front ↓)'],
  bottom: ['底视图 Bottom (仰视·正朝上↑)', 'Bottom Ortho (Front ↑)'],
};
const DEFAULT_PROJ_NAMES = DEFAULT_PROJECT_NAMES;
const LOCAL_PRESET_KEY = 'morphogem.nodePresets.v1';

// 2D Line-segment intersection helper for Knife Wire Cutter
function segmentsIntersect(ax, ay, bx, by, cx, cy, dx, dy) {
  const ccw = (p1x, p1y, p2x, p2y, p3x, p3y) => (p3y - p1y) * (p2x - p1x) > (p2y - p1y) * (p3x - p1x);
  return (ccw(ax, ay, cx, cy, dx, dy) !== ccw(bx, by, cx, cy, dx, dy)) &&
         (ccw(ax, ay, bx, by, cx, cy) !== ccw(ax, ay, bx, by, dx, dy));
}

function sampleCubicBezier(x0, y0, x1, y1, x2, y2, x3, y3, steps = 18) {
  const pts = [];
  for (let i = 0; i <= steps; i++) {
    const t = i / steps;
    const mt = 1 - t;
    const x = mt * mt * mt * x0 + 3 * mt * mt * t * x1 + 3 * mt * t * t * x2 + t * t * t * x3;
    const y = mt * mt * mt * y0 + 3 * mt * mt * t * y1 + 3 * mt * t * t * y2 + t * t * t * y3;
    pts.push([x, y]);
  }
  return pts;
}

function polylineIntersectsBezier(polyPts, x0, y0, x3, y3) {
  if (polyPts.length < 2) return false;
  const dx = Math.max(60, Math.abs(x3 - x0) * 0.5);
  const curve = sampleCubicBezier(x0, y0, x0 + dx, y0, x3 - dx, y3, x3, y3, 18);
  for (let i = 0; i < polyPts.length - 1; i++) {
    const [ax, ay] = polyPts[i];
    const [bx, by] = polyPts[i + 1];
    for (let j = 0; j < curve.length - 1; j++) {
      const [cx, cy] = curve[j];
      const [dx2, dy2] = curve[j + 1];
      if (segmentsIntersect(ax, ay, bx, by, cx, cy, dx2, dy2)) return true;
    }
  }
  return false;
}

export function initNodeCanvas(hooks) {
  if (!document.querySelector('link[href="./node-canvas.css"]')) {
    const link = document.createElement('link');
    link.rel = 'stylesheet';
    link.href = './node-canvas.css';
    document.head.append(link);
  }

  // Blender-style workspace tabs. Tripo remains a separate native desktop tab.
  const modeBar = document.createElement('div');
  modeBar.className = 'workspace-mode-switch';
  modeBar.innerHTML = `
    <button type="button" class="workspace-mode-btn active" data-ws-mode="canvas">🕸️ 节点连线</button>
    <button type="button" class="workspace-mode-btn" data-ws-mode="viewport">🧊 合并模型</button>
    <button type="button" class="workspace-mode-btn" data-ws-mode="viewport2d">${tr('🎭 Live2D · 2.5D 皮套', '🎭 2.5D Live2D')}</button>
    ${window.morphogemDesktop ? '<button type="button" id="wsTabTripo" class="workspace-mode-btn ws-tripo-btn" data-ws-mode="tripo" title="切换到内嵌 Tripo 云端工作区"><span class="ws-tripo-dot"></span><span class="ws-tripo-label">Tripo</span></button>' : ''}
  `;
  const mountSlot = document.querySelector('#headerCenterSlot') || document.querySelector('header .identity');
  if (mountSlot) mountSlot.append(modeBar);

  const root = document.createElement('section');
  root.id = 'nodeGraphWorkspace';
  root.innerHTML = `
    <div class="ng-toolbar">
      <button type="button" id="ngAgentFlowBtn" class="ng-btn amber"></button>
      <div class="ng-toolbar-group">
        <select id="ngTemplateSelect" class="ng-select" title="选择内置或自定义保存的整图模板"></select>
        <button type="button" id="ngApplyTemplate" class="ng-btn icon-btn" title="重置套用左侧选中的模板（保留已上传的主立绘与参考图）">↻</button>
        <span class="ng-sep"></span>
        <select id="ngGlobalRatioSelect" class="ng-select" title="快速切换体型与头身比预设" style="max-width:168px"></select>
        <button type="button" id="ngEditProportionBtn" class="ng-btn cyan" title="打开可视化体型比例设计器：实时滑块微调头身比、肩宽、腰胯、腿长">🧍 体型</button>
        <span class="ng-sep"></span>
        <button type="button" id="ngQuickAddBtn" class="ng-btn amber" title="搜索并添加节点或自定义分支 (快捷键 Shift+A / Space)">+ 添加 <span class="ng-kbd">Shift+A</span></button>
        <button type="button" id="ngFitCanvas" class="ng-btn" title="聚焦选中节点或适应全图 (F / Home)">适应视图</button>
        <button type="button" id="ngAutoLayoutBtn" class="ng-btn" title="自动按拓扑整理全部节点排版，彻底消除节点重叠 (快捷键 L)">📐 整理</button>
        <button type="button" id="ngCompactModeBtn" class="ng-btn" title="折叠繁琐参数，仅保留生成效果图与核心按钮，一屏对比多部件 (快捷键 H)">👁️ 紧凑看图</button>
      </div>
      <div class="ng-toolbar-group">
        <button type="button" id="ngGalleryBtn" class="ng-btn cyan" title="同屏展开全角色所有拆分件与正交多视图效果图总览画廊">🖼️ 效果总览</button>
        <button type="button" id="ngBlenderMcpBtn" class="ng-btn emerald" title="查看本机 agy CLI 与 Blender 本地引擎运行状态">🔧 本地引擎</button>
        <button type="button" id="ngAgySessionsBtn" class="ng-btn cyan" title="打开统一 AI 建模助手面板（柔体→Tripo · 硬表面→Blender白模+Tripo上色）">🧠 AI 建模助手</button>
        <button type="button" id="ngRequestViews" class="ng-btn primary">✨ 全自动建模</button>
      </div>
    </div>
    <div class="ng-exec-banner" id="ngExecBanner" hidden>
      <div class="ng-exec-main">
        <span class="ng-exec-dot"></span>
        <strong id="ngExecTitle"></strong>
        <span id="ngExecMsg" class="ng-exec-msg"></span>
      </div>
      <div class="ng-exec-actions">
        <button type="button" id="ngExecViewPrompt" class="ng-btn" hidden>📺 打开会话控制台</button>
        <button type="button" id="ngExecCancel" class="ng-btn danger" hidden>⏹ 停止并解锁</button>
      </div>
    </div>
    <div id="ngAgentFlow" hidden></div>
    <div class="ng-stage" id="ngStage">
      <div class="ng-world" id="ngWorld">
        <svg class="ng-edges-svg" id="ngEdgesSvg"></svg>
        <div id="ngNodesLayer"></div>
      </div>
      <div class="ng-box-select" id="ngBoxSelect" hidden></div>
      <div class="ng-canvas-footer" id="ngFooterHint">左键拖拽空白：框选节点（Shift 加选 / Ctrl 减选）· 右键节点或选区：存模板/存分支/添加/删除 · 中键或右键拖拽：平移画布 · Space / Shift+A 快速添加</div>
      <div class="ng-nav-toggle" id="ngNavToggle" role="group" aria-label="画布左键交互模式">
        <button type="button" class="ng-nav-btn active" data-nav-tool="box" title="左键拖拽空白处框选多个节点（默认 · 中键/右键拖拽平移）">⬚ 框选</button>
        <button type="button" class="ng-nav-btn" data-nav-tool="pan" title="左键拖拽空白处平移画布（按 B 仍可框选）">✋ 平移</button>
      </div>
    </div>

    <!-- Floating Quick-Add Search Palette -->
    <div class="ng-quick-menu" id="ngQuickMenu" hidden>
      <div class="ng-quick-head">
        <div class="ng-quick-filter-tag" id="ngQuickFilterTag" hidden></div>
        <input type="text" class="ng-quick-search" id="ngQuickSearch" placeholder="搜索节点或自定义分支 (↑↓选择 · Enter创建 · Esc关闭)…" autocomplete="off">
      </div>
      <div class="ng-quick-list" id="ngQuickList"></div>
    </div>

    <!-- Right-Click Blender-Style Node / Box-Selection / Canvas Context Menu -->
    <div class="ng-ctx-menu" id="ngCtxMenu" hidden>
      <div class="ng-ctx-header" id="ngCtxHeader">画布操作</div>
      <button type="button" class="ng-ctx-btn" data-ctx="add-node" id="ngCtxAddNodeBtn"><span>➕ 添加节点 / 分支…</span><span class="ng-kbd">Shift+A</span></button>
      <div class="ng-ctx-sep" id="ngCtxAiSep"></div>
      <button type="button" class="ng-ctx-btn" data-ctx="preview-part-model" id="ngCtxPreviewModelBtn" hidden><span>🗿 展开预览：视图 + 3D 白模</span></button>
      <button type="button" class="ng-ctx-btn" data-ctx="export-part-model" id="ngCtxExportModelBtn" hidden><span>⬇ 导出此节点 3D 模型 (FBX + GLB)</span></button>
      <button type="button" class="ng-ctx-btn" data-ctx="ai-request" id="ngCtxAiReqBtn" hidden><span>✨ 复制选中节点 AI 指令</span></button>
      <button type="button" class="ng-ctx-btn" data-ctx="confirm-designs" id="ngCtxConfirmDesignsBtn" hidden><span>✓ 批量确认选中拆件定稿</span></button>
      <button type="button" class="ng-ctx-btn" data-ctx="confirm-clay-assembly" id="ngCtxConfirmClayAsmBtn" hidden><span>✓ 确认白模拼接 · 进入分件上色</span></button>
      <button type="button" class="ng-ctx-btn" data-ctx="unlock" id="ngCtxUnlockBtn" hidden><span>🔓 解锁选中节点</span></button>
      <button type="button" class="ng-ctx-btn" data-ctx="export-views" id="ngCtxExportViewsBtn" hidden><span>📤 导出选中节点视图 (.zip)</span></button>
      <div class="ng-ctx-sep" id="ngCtxPresetSep"></div>
      <button type="button" class="ng-ctx-btn" data-ctx="save-branch" id="ngCtxSaveBranchBtn"><span>🌿 将选中节点存为「分支预设」…</span></button>
      <button type="button" class="ng-ctx-btn" data-ctx="save-template" id="ngCtxSaveTemplateBtn"><span>💾 将当前画布存为「模板」…</span></button>
      <div class="ng-ctx-sep" id="ngCtxEditSep"></div>
      <button type="button" class="ng-ctx-btn" data-ctx="clone" id="ngCtxCloneBtn"><span>📋 克隆选中节点</span><span class="ng-kbd">Shift+D</span></button>
      <button type="button" class="ng-ctx-btn" data-ctx="grab" id="ngCtxGrabBtn"><span>✥ 抓取自由移动</span><span class="ng-kbd">G</span></button>
      <button type="button" class="ng-ctx-btn" data-ctx="toggle-collapse" id="ngCtxCollapseBtn"><span>👁️ 折叠 / 展开节点参数</span><span class="ng-kbd">H</span></button>
      <button type="button" class="ng-ctx-btn" data-ctx="auto-layout" id="ngCtxAutoLayoutBtn"><span>📐 自动整理全部节点排版</span><span class="ng-kbd">L</span></button>
      <button type="button" class="ng-ctx-btn" data-ctx="focus" id="ngCtxFocusBtn"><span>🎯 聚焦选中 / 适应视图</span><span class="ng-kbd">F</span></button>
      <button type="button" class="ng-ctx-btn" data-ctx="select-all" id="ngCtxSelectAllBtn"><span>⬚ 全选所有节点</span><span class="ng-kbd">A</span></button>
      <button type="button" class="ng-ctx-btn" data-ctx="unlink" id="ngCtxUnlinkBtn"><span>✂ 断开选中节点连线</span></button>
      <div class="ng-ctx-sep" id="ngCtxDangerSep"></div>
      <button type="button" class="ng-ctx-btn danger" data-ctx="delete" id="ngCtxDeleteBtn"><span>🗑 删除选中节点</span><span class="ng-kbd">Del / X</span></button>
    </div>
  `;
  const appContent = document.querySelector('.app-content') || document.body;
  appContent.prepend(root);

  // Mount secondary canvas commands into Blender Row 2 Topbar menus (文件 / 编辑)
  const fileMenuSlot = document.querySelector('#blFileCanvasSlot');
  const editMenuSlot = document.querySelector('#blEditCanvasSlot');
  let fallbackMenuBox = null;
  if (!fileMenuSlot || !editMenuSlot) {
    fallbackMenuBox = document.createElement('div');
    fallbackMenuBox.hidden = true;
    root.append(fallbackMenuBox);
  }
  const fileHost = fileMenuSlot || fallbackMenuBox;
  fileHost.innerHTML = `
    <button type="button" id="ngExportViewsBtn" class="bl-menu-item" role="menuitem" title="批量打包导出所有部件视图，或自由勾选导出指定节点的视图 (.zip)">
      <span class="bl-menu-label">📤 导出部件多视图 (.zip)…</span>
    </button>
  `;
  const editHost = editMenuSlot || fallbackMenuBox;
  editHost.innerHTML = `
    <button type="button" id="ngUndoBtn" class="bl-menu-item" role="menuitem" title="撤销上一步节点操作 (Ctrl+Z)" disabled>
      <span class="bl-menu-label">↩ 撤销</span>
      <span class="bl-kbd">Ctrl+Z</span>
    </button>
    <button type="button" id="ngRedoBtn" class="bl-menu-item" role="menuitem" title="重做节点操作 (Ctrl+Y)" disabled>
      <span class="bl-menu-label">↪ 重做</span>
      <span class="bl-kbd">Ctrl+Y</span>
    </button>
    <div class="bl-menu-sep"></div>
    <button type="button" id="ngInspectAllViewsBtn" class="bl-menu-item" role="menuitem" title="将画布中所有部件的拆分图与正交多视图按行排开，一屏总览对比">
      <span class="bl-menu-label">🔍 全图多视图总览</span>
    </button>
    <button type="button" id="ngMenuAutoLayout" class="bl-menu-item" role="menuitem" title="按拓扑列自动整理所有节点间距，避免节点互相遮挡 (L)">
      <span class="bl-menu-label">📐 自动整理节点排版</span>
      <span class="bl-kbd">L</span>
    </button>
    <button type="button" id="ngMenuToggleCompact" class="bl-menu-item" role="menuitem" title="折叠繁琐参数，仅显示生成效果图与核心按钮 (H)">
      <span class="bl-menu-label">👁️ 切换紧凑看图模式</span>
      <span class="bl-kbd">H</span>
    </button>
    <div class="bl-menu-sep"></div>
    <button type="button" id="ngSaveTemplate" class="bl-menu-item" role="menuitem" title="将当前画布或框选节点的拓扑与参数保存为模板">
      <span class="bl-menu-label">💾 将当前画布/选区存为模板…</span>
    </button>
    <button type="button" id="ngSaveBranch" class="bl-menu-item" role="menuitem" title="将当前选中的节点保存为可复用的分支预设">
      <span class="bl-menu-label">🌿 将选中节点存为分支预设…</span>
    </button>
    <button type="button" id="ngManagePresets" class="bl-menu-item" role="menuitem" title="管理已保存的个人模板与分支预设">
      <span class="bl-menu-label">⚙ 管理模板与分支预设…</span>
    </button>
    <button type="button" id="ngModsBtn" class="bl-menu-item" role="menuitem" title="管理、导入或打包分享社区节点与模板 Mod (.mgmod)">
      <span class="bl-menu-label">🧩 社区 Mod 扩展…</span>
      <span class="bl-item-badge" id="ngModsBtnCount">0</span>
    </button>
    <div class="bl-menu-sep"></div>
    <button type="button" id="ngDeleteSelected" class="bl-menu-item danger" role="menuitem" title="删除选中的节点 (Delete / Backspace / X)" disabled>
      <span class="bl-menu-label">🗑 删除选中节点</span>
      <span class="bl-kbd">Del / X</span>
    </button>
    <button type="button" id="ngRunAllTripo" class="bl-menu-item" role="menuitem" title="旧版可选通道：批量执行画布中的 Tripo 3D 建模节点">
      <span class="bl-menu-label">▶ 批量运行旧版 Tripo 节点</span>
    </button>
  `;

  // Multi-View Side-by-Side Comparison Lightbox (expands ALL views of a node at once!)
  const previewDlg = document.createElement('dialog');
  previewDlg.id = 'ngImagePreviewDialog';
  previewDlg.innerHTML = `
    <div class="dialog-top">
      <h2 id="ngPreviewTitle">多视图同屏对比检视</h2>
      <button type="button" id="ngClosePreview">×</button>
    </div>
    <div class="mv-inspector-toolbar">
      <div style="display:flex;align-items:center;gap:10px;flex-wrap:wrap">
        <div style="display:inline-flex;gap:4px">
          <button type="button" class="ng-pill active" id="mvScopeSingleBtn">当前部件 (1×4)</button>
          <button type="button" class="ng-pill" id="mvScopeMatrixBtn">📋 全角色所有部件总表 (N×4)</button>
        </div>
        <label style="display:inline-flex;align-items:center;gap:6px;font-size:12px;color:#e0f2fe;font-weight:600;cursor:pointer">
          <input type="checkbox" id="mvShowLaserChk" checked>
          <span id="mvShowLaserLabel">📏 显示像素上下对齐激光参考线</span>
        </label>
        <span id="mvAlignSummary" style="font-size:11.5px;color:#94a3b8"></span>
      </div>
      <div class="mv-bg-pills">
        <span id="mvBgLabel" style="font-size:11.5px;color:#94a3b8;margin-right:4px">检视底色:</span>
        <button type="button" class="ng-pill active" data-mv-bg="checker">🏁 棋盘格</button>
        <button type="button" class="ng-pill" data-mv-bg="black">⬛ 纯黑</button>
        <button type="button" class="ng-pill" data-mv-bg="white">⬜ 纯白</button>
        <button type="button" class="ng-pill" data-mv-bg="magenta" title="品红底色可一秒暴露漏抠的纯白内孔或白边">🟪 品红检白边</button>
      </div>
    </div>
    <div class="mv-sheet-grid" id="mvSheetGrid" data-bg="checker"></div>
    <div class="mv-matrix-stack" id="mvMatrixStack" hidden></div>
    <input type="file" id="ngReplaceViewInput" accept=".png,.jpg,.jpeg,.webp" hidden>
    <div class="dialog-actions" style="margin-top:12px;justify-content:space-between;flex-wrap:wrap;gap:8px">
      <span id="mvFooterTip" style="font-size:11.5px;color:#94a3b8">提示：可直接将本地图片拖拽到任意视角槽位上进行替换</span>
      <div style="display:flex;gap:8px;align-items:center">
        <button type="button" id="mvExportViewsBtn" class="ng-btn emerald">📤 打包导出当前部件视图 (.zip)</button>
        <button type="button" id="ngClosePreviewBtn" class="ng-btn primary">关闭检视窗</button>
      </div>
    </div>
  `;
  document.body.append(previewDlg);

  // In-App agy CLI + Local Blender Engine Status Dialog
  const blenderMcpDlg = document.createElement('dialog');
  blenderMcpDlg.id = 'ngBlenderMcpDialog';
  blenderMcpDlg.innerHTML = `
    <div class="dialog-top">
      <h2 id="bmcpTitle">🔧 软件内 agy CLI 与本机 Blender 引擎状态</h2>
      <button type="button" id="bmcpCloseBtn">×</button>
    </div>
    <div id="bmcpStatusCard" style="display:flex;flex-direction:column;gap:8px;padding:10px 12px;border-radius:10px;background:rgba(15,23,42,0.85);border:1px solid rgba(52,211,153,0.3);margin-bottom:10px;font-size:12px;color:#e2e8f0"></div>
    <div style="display:flex;gap:8px;flex-wrap:wrap;margin-bottom:12px">
      <button type="button" id="bmcpLaunchBtn" class="ng-btn emerald">🚀 启动可视化 Blender 视口 (:9879)</button>
      <button type="button" id="bmcpRefreshBtn" class="ng-btn cyan">🔄 刷新引擎状态</button>
      <button type="button" id="bmcpOpenSettingsBtn" class="ng-btn primary">⚙ 配置 agy CLI 与路径</button>
      <button type="button" id="bmcpOpenSessionsBtn" class="ng-btn">🧠 打开 AI 主控台</button>
    </div>
    <div style="font-size:11.5px;color:#94a3b8;margin-bottom:6px">综合流程由统一 AI 助手自动协调本机 BlenderMCP（硬表面白模）与 Tripo Studio（柔体建模与全局上色）：</div>
    <pre id="bmcpJsonPre" style="margin:0;padding:10px;border-radius:8px;background:#070b14;border:1px solid rgba(148,163,184,0.22);color:#a5f3fc;font-size:11px;overflow:auto;max-height:190px"></pre>
    <div class="dialog-actions" style="margin-top:12px;justify-content:flex-end">
      <button type="button" id="bmcpDoneBtn" class="ng-btn">关闭</button>
    </div>
  `;
  document.body.append(blenderMcpDlg);

  // 3D Scorer 4-Column Visual Diagnostic Board Lightbox
  const scorerAuditDlg = document.createElement('dialog');
  scorerAuditDlg.id = 'ngScorerAuditDialog';
  scorerAuditDlg.innerHTML = `
    <div class="dialog-top">
      <h2 id="scorerAuditTitle">🎯 三维模型打分诊断看板</h2>
      <button type="button" id="scorerAuditCloseBtn">×</button>
    </div>
    <div id="scorerAuditSummary" style="display:flex;flex-wrap:wrap;gap:8px;align-items:center;margin-bottom:10px;font-size:12px"></div>
    <div id="scorerAuditBoardWrap" style="text-align:center;background:#0a0f1c;border-radius:10px;padding:8px;border:1px solid rgba(148,163,184,0.2);max-height:56vh;overflow:auto">
      <img id="scorerAuditImg" alt="3D Audit Board" style="max-width:100%;border-radius:6px;display:block;margin:0 auto">
    </div>
    <div id="scorerAuditDefects" style="display:grid;grid-template-columns:repeat(auto-fit,minmax(260px,1fr));gap:8px;margin-top:10px;max-height:24vh;overflow:auto"></div>
    <div class="dialog-actions" style="margin-top:12px;justify-content:flex-end">
      <button type="button" id="scorerAuditDoneBtn" class="ng-btn primary">关闭看板</button>
    </div>
  `;
  document.body.append(scorerAuditDlg);
  bindImageZoom(scorerAuditDlg.querySelector('#scorerAuditImg'), () => scorerAuditDlg.querySelector('#scorerAuditTitle').textContent);

  async function openBlenderMcpModal() {
    const card = blenderMcpDlg.querySelector('#bmcpStatusCard');
    const pre = blenderMcpDlg.querySelector('#bmcpJsonPre');
    const launchBtn = blenderMcpDlg.querySelector('#bmcpLaunchBtn');
    const openCfgBtn = blenderMcpDlg.querySelector('#bmcpOpenSettingsBtn');
    const openSessBtn = blenderMcpDlg.querySelector('#bmcpOpenSessionsBtn');
    card.textContent = tr('正在检测 agy CLI 与本机 Blender 引擎…', 'Checking agy CLI & local Blender engine...');
    if (!blenderMcpDlg.open) blenderMcpDlg.showModal();
    try {
      const [blRes, agyRes] = await Promise.all([
        fetch('/api/node-graph/blender-mcp-status'),
        fetch('/api/agy/status'),
      ]);
      const data = await blRes.json();
      const agy = await agyRes.json().catch(() => ({}));
      const liveOk = Boolean(data?.liveBridge?.connected);
      const agyOk = Boolean(agy?.installed && agy?.authenticated);
      const agyText = !agy?.installed
        ? '<span style="color:#fbbf24">⚠ 未检测到 agy CLI（请点击下方「配置 agy CLI 与路径」扫描或安装）</span>'
        : !agyOk
          ? `<span style="color:#fbbf24">⚠ 已检测到 (${agy.agyPath})，等待登录：${agy.authStatusMessage || '未登录'}</span>`
          : `<span style="color:#34d399">✓ 已连接 (${agy.version || 'agy CLI'} · ${agy.agyPath})</span>`;
      card.innerHTML = `
        <div><strong>Antigravity CLI (agy)：</strong> ${agyText}</div>
        <div><strong>Blender 可执行文件：</strong> ${data.blenderFound ? `<span style="color:#34d399">✓ ${data.blenderPath}</span>` : '<span style="color:#fbbf24">⚠ 未配置（请在「⚙ 设置」中指定 blender.exe）</span>'}</div>
        <div><strong>可视化 Blender 桥接 (127.0.0.1:${data.liveBridge?.port || 9879})：</strong> ${liveOk ? `<span style="color:#34d399">● 在线 (${data.liveBridge.blenderVersion || 'Blender Live'})</span>` : '<span style="color:#94a3b8">○ 未连接（未开启时自动以无头后台模式快速执行）</span>'}</div>
      `;
      const summaryLines = [
        `In-App Execution Mode: Master Coordinator + Dispatched Worker Sessions`,
        `agy Path: ${agy?.agyPath || '(not configured)'}`,
        `Model / Effort: ${agy?.model || '(CLI default)'} / ${agy?.effort || 'default'}`,
        '',
        'Master Orchestrator: [master] Main Studio Chat (auto-dispatches workers below)',
        'Dispatched Worker Sub-Sessions:',
        ...AGY_SESSION_STAGES.map(s => `  - [${s.id}] ${s.zh} (${s.en})`),
      ];
      pre.textContent = summaryLines.join('\n');
      launchBtn.disabled = !data.blenderFound;
      if (openCfgBtn) {
        openCfgBtn.onclick = () => {
          blenderMcpDlg.close();
          hooks.openAiConfig?.();
        };
      }
      if (openSessBtn) {
        openSessBtn.onclick = () => {
          blenderMcpDlg.close();
          hooks.openAgyDrawer?.();
        };
      }
    } catch (err) {
      card.textContent = err?.message || String(err);
    }
  }
  blenderMcpDlg.querySelector('#bmcpCloseBtn').onclick = () => blenderMcpDlg.close();
  blenderMcpDlg.querySelector('#bmcpDoneBtn').onclick = () => blenderMcpDlg.close();
  blenderMcpDlg.querySelector('#bmcpRefreshBtn').onclick = () => void openBlenderMcpModal();
  blenderMcpDlg.querySelector('#bmcpLaunchBtn').onclick = async () => {
    try {
      const res = await fetch('/api/node-graph/launch-blender-live', {method: 'POST'});
      const data = await res.json();
      if (!res.ok) throw Error(data.error || '启动失败');
      hooks.toast(data.alreadyRunning ? tr('✓ Blender 实时桥接已在线', '✓ Blender live bridge is already online') : (data.message || tr('✓ 已启动 Blender 实时建模窗口', '✓ Launched Blender live bridge')), 4200);
      setTimeout(() => void openBlenderMcpModal(), 2400);
    } catch (err) {
      hooks.toast(err?.message || String(err));
    }
  };

  function scoreStageLabel(stage) {
    switch (stage) {
      case 'clay_assembly': return tr('白模拼接', 'Clay Assembly');
      case 'coloring': return tr('上色 ΔE', 'Coloring ΔE');
      case 'material': return tr('材质 5D PBR', 'Material 5D PBR');
      default: return tr('白模 V2', 'Clay V2');
    }
  }

  function auditTarget(value) {
    return Number.isFinite(Number(value)) ? Math.max(60, Math.min(98, Number(value))) : 85;
  }

  function openScorerAuditModal(scorerNodeId) {
    const g = currentGraph();
    const sc = getNode(g, scorerNodeId);
    if (!sc || sc.type !== 'model_scorer') return;
    const imgUrl = fileUrl(sc.data?.boardImage);
    const titleEl = scorerAuditDlg.querySelector('#scorerAuditTitle');
    const sumEl = scorerAuditDlg.querySelector('#scorerAuditSummary');
    const imgEl = scorerAuditDlg.querySelector('#scorerAuditImg');
    const defEl = scorerAuditDlg.querySelector('#scorerAuditDefects');
    const stg = sc.data?.evaluatedStage || 'clay';
    const stgLbl = scoreStageLabel(stg);
    titleEl.textContent = `🎯 ${sc.params?.title || '打分闭环'} — ${stgLbl}`;
    const scVal = sc.data?.currentScore;
    const thrVal = effectiveThresholdForStage(sc, stg);
    const passTag = scorerPassed(sc, g)
      ? `<span class="ng-pill active" style="border-color:#34d399;color:#6ee7b7">✓ ${tr('已达标', 'Passed')} (${scVal}% ≥ ${thrVal}%)</span>`
      : `<span class="ng-pill" style="border-color:#f87171;color:#fca5a5">⚠ ${tr('未通过', 'Not passed')} (${scVal ?? '--'}% · ${tr('目标', 'Target')} ≥ ${thrVal}%)</span>`;
    const m = sc.data?.metrics || {};
    const metricPills = Object.entries(m).slice(0, 7).map(([k, v]) => `<span class="ng-pill">${k}: ${v}</span>`).join('');
    sumEl.innerHTML = passTag + metricPills;
    if (imgUrl) {
      imgEl.src = imgUrl;
      imgEl.hidden = false;
    } else {
      imgEl.hidden = true;
    }
    defEl.replaceChildren();
    const allDef = [
      ...(sc.data?.defects || []).map(d => ({...d, kind: 'red'})),
      ...(sc.data?.surfaceDefects || []).map(d => ({...d, kind: 'orange'})),
    ];
    if (!allDef.length) {
      defEl.innerHTML = `<div style="color:#94a3b8;font-size:12px;padding:6px">${tr('暂无明显局部缺陷红/橙框。', 'No high-severity defect boxes flagged.')}</div>`;
    } else {
      for (const d of allDef) {
        const card = document.createElement('div');
        card.className = `ng-defect-item ${d.kind}`;
        card.innerHTML = `
          <div style="font-weight:700;font-size:11.5px;margin-bottom:3px">${d.kind === 'orange' ? '🟧' : '🟥'} ${d.id || ''} [${d.view || ''}] · ${d.cause || d.dominant_cause || ''}</div>
          <div style="font-size:11px;color:#cbd5e1">${d.fix_action || `bbox=${JSON.stringify(d.bbox_px || [])}`}</div>
        `;
        defEl.append(card);
      }
    }
    scorerAuditDlg.showModal();
  }
  function openSplitAuditModal(partDesignId) {
    const g = currentGraph();
    const pd = getNode(g, partDesignId);
    if (!pd || pd.type !== 'part_design' || !pd.data?.splitAudit) return;
    const sa = pd.data.splitAudit;
    const imgUrl = fileUrl(sa.boardImage);
    const titleEl = scorerAuditDlg.querySelector('#scorerAuditTitle');
    const sumEl = scorerAuditDlg.querySelector('#scorerAuditSummary');
    const imgEl = scorerAuditDlg.querySelector('#scorerAuditImg');
    const defEl = scorerAuditDlg.querySelector('#scorerAuditDefects');
    titleEl.textContent = `✂️ ${pd.params?.partName || pd.id} — ${tr('拆分结构五维审计诊断', 'Split Structural Audit')}`;
    const scVal = sa.score;
    const thrVal = auditTarget(pd.params?.splitThreshold);
    const passTag = splitAuditPassed(pd)
      ? `<span class="ng-pill active" style="border-color:#34d399;color:#6ee7b7">✓ ${tr('通过', 'PASSED')} (${scVal}% ≥ ${thrVal}%)</span>`
      : `<span class="ng-pill" style="border-color:#f87171;color:#fca5a5">⚠ ${sa.bomOverGrouped ? tr('BOM过粗建议拆细', 'BOM Over-Grouped') : tr('未通过', 'NEEDS FIX')} (${scVal ?? '--'}% · ${tr('目标', 'Target')} ≥ ${thrVal}%)</span>`;
    const dimLabels = {
      anti_hallucination: tr('防脑补(30%)', 'NoHalluc(30%)'),
      topology_layout: tr('拓扑布局(25%)', 'Topology(25%)'),
      proportion_silhouette: tr('比例轮廓(20%)', 'Proportion(20%)'),
      assembly_isolation: tr('接口洁净(15%)', 'Isolation(15%)'),
      style_albedo: tr('固有色(10%)', 'Albedo(10%)'),
    };
    const dimPills = Object.entries(sa.dimensionScores || {})
      .map(([k, v]) => `<span class="ng-pill">${dimLabels[k] || k}: ${v}</span>`)
      .join('');
    sumEl.innerHTML = passTag + dimPills;
    if (imgUrl) {
      imgEl.src = imgUrl;
      imgEl.hidden = false;
    } else {
      imgEl.hidden = true;
    }
    defEl.replaceChildren();
    if (sa.summary) {
      const sCard = document.createElement('div');
      sCard.className = 'ng-defect-item';
      sCard.innerHTML = `<div style="font-size:11.5px;color:#e2e8f0">${sa.summary}</div>`;
      defEl.append(sCard);
    }
    for (const d of (sa.defects || [])) {
      const card = document.createElement('div');
      card.className = `ng-defect-item ${(Number(d?.severity) || 0) >= 0.75 ? 'red' : 'orange'}`;
      card.innerHTML = `
        <div style="font-weight:700;font-size:11.5px;margin-bottom:3px">${(Number(d?.severity) || 0) >= 0.75 ? '🟥' : '🟧'} ${d.code || 'DEFECT'} · ${d.cause || ''}</div>
        <div style="font-size:11px;color:#cbd5e1">${d.fixAction || ''}</div>
      `;
      defEl.append(card);
    }
    if (Array.isArray(sa.repairActions) && sa.repairActions.length) {
      const rCard = document.createElement('div');
      rCard.className = 'ng-defect-item';
      rCard.innerHTML = `<div style="font-weight:700;font-size:11px;color:#5eead4;margin-bottom:2px">${tr('修复动作建议', 'Repair Actions')}</div><div style="font-size:11px;color:#cbd5e1">${sa.repairActions.join('<br>')}</div>`;
      defEl.append(rCard);
    }
    scorerAuditDlg.showModal();
  }
  function openViewsAuditModal(viewsNodeId) {
    const g = currentGraph();
    const vn = getNode(g, viewsNodeId);
    if (!vn || !['part_views', 'balance_views'].includes(vn.type) || !vn.data?.viewsAudit) return;
    const va = vn.data.viewsAudit;
    const imgUrl = fileUrl(va.boardImage);
    const titleEl = scorerAuditDlg.querySelector('#scorerAuditTitle');
    const sumEl = scorerAuditDlg.querySelector('#scorerAuditSummary');
    const imgEl = scorerAuditDlg.querySelector('#scorerAuditImg');
    const defEl = scorerAuditDlg.querySelector('#scorerAuditDefects');
    titleEl.textContent = `📐 ${vn.params?.partName || vn.id} — ${tr('正交多视图三维对齐审计', 'Orthographic Multi-View Alignment Audit')}`;
    const scVal = va.score;
    const thrVal = auditTarget(vn.params?.viewsThreshold);
    const passTag = viewsAuditPassed(vn, g)
      ? `<span class="ng-pill active" style="border-color:#34d399;color:#6ee7b7">✓ ${tr('通过', 'PASSED')} (${scVal}% ≥ ${thrVal}%)</span>`
      : `<span class="ng-pill" style="border-color:#f87171;color:#fca5a5">⚠ ${va.hasFatalMisalignment ? tr('朝向/3D错位封顶', 'Fatal Misalignment Cap') : tr('未通过', 'NEEDS FIX')} (${scVal ?? '--'}% · ${tr('目标', 'Target')} ≥ ${thrVal}%)</span>`;
    const quantPill = va.quantScore != null
      ? `<span class="ng-pill" style="border-color:#38bdf8;color:#7dd3fc">${tr('纯数学量化', 'Quant Math')}: ${va.quantScore}%</span>`
      : '';
    const qm = va.quantMetrics || {};
    const metricPills = [
      ['F↔B', qm.front_back_mirror_pct],
      ['L↔R', qm.left_right_mirror_pct],
      ['T↔B', qm.top_bottom_mirror_pct],
      [tr('3D视觉壳', '3D Hull'), qm.visual_hull_consistency_pct],
      [tr('XYZ闭合', 'XYZ Box'), qm.xyz_box_closure_pct],
      [tr('Z曲线', 'Z-Prof'), qm.z_profile_consistency_pct],
    ]
      .filter(([, v]) => v != null)
      .map(([lbl, v]) => `<span class="ng-pill">${lbl}: ${v}%</span>`)
      .join('');
    const linked = va.dimensionScores?.whole_model_consistency != null;
    const dimLabels = {
      whole_model_consistency: tr('整机一致性(30%)', 'Whole-model match (30%)'),
      cross_view_alignment: tr('跨视角3D对齐', 'Cross-Align') + (linked ? '(25%)' : '(30%)'),
      mirror_orientation: tr('镜像朝向', 'Mirror') + (linked ? '(15%)' : '(25%)'),
      ortho_purity: tr('零透视正交', 'Ortho') + (linked ? '(10%)' : '(20%)'),
      design_fidelity: tr('原图还原(15%)', 'Fidelity(15%)'),
      detail_albedo_consistency: tr('材质固有色', 'Albedo') + (linked ? '(5%)' : '(10%)'),
    };
    const dimPills = Object.entries(va.dimensionScores || {})
      .map(([k, v]) => `<span class="ng-pill">${dimLabels[k] || k}: ${v}</span>`)
      .join('');
    const repPill = Array.isArray(va.repairViews) && va.repairViews.length
      ? `<span class="ng-pill" style="border-color:#fbbf24;color:#fde68a">${tr('定点返工视角', 'Repair Views')}: ${va.repairViews.join(', ')}</span>`
      : '';
    sumEl.innerHTML = passTag + quantPill + repPill + metricPills + dimPills;
    if (imgUrl) {
      imgEl.src = imgUrl;
      imgEl.hidden = false;
    } else {
      imgEl.hidden = true;
    }
    defEl.replaceChildren();
    if (va.summary) {
      const sCard = document.createElement('div');
      sCard.className = 'ng-defect-item';
      sCard.innerHTML = `<div style="font-size:11.5px;color:#e2e8f0">${va.summary}</div>`;
      defEl.append(sCard);
    }
    for (const d of (va.defects || [])) {
      const card = document.createElement('div');
      card.className = `ng-defect-item ${(Number(d?.severity) || 0) >= 0.75 ? 'red' : 'orange'}`;
      card.innerHTML = `
        <div style="font-weight:700;font-size:11.5px;margin-bottom:3px">${(Number(d?.severity) || 0) >= 0.75 ? '🟥' : '🟧'} ${d.code || 'DEFECT'}${d.view ? ` [${d.view}]` : ''} · ${d.cause || ''}</div>
        <div style="font-size:11px;color:#cbd5e1">${d.fixAction || ''}</div>
      `;
      defEl.append(card);
    }
    if (Array.isArray(va.repairActions) && va.repairActions.length) {
      const rCard = document.createElement('div');
      rCard.className = 'ng-defect-item';
      rCard.innerHTML = `<div style="font-weight:700;font-size:11px;color:#5eead4;margin-bottom:2px">${tr('修复动作建议', 'Repair Actions')}</div><div style="font-size:11px;color:#cbd5e1">${va.repairActions.join('<br>')}</div>`;
      defEl.append(rCard);
    }
    scorerAuditDlg.showModal();
  }
  scorerAuditDlg.querySelector('#scorerAuditCloseBtn').onclick = () => scorerAuditDlg.close();
  scorerAuditDlg.querySelector('#scorerAuditDoneBtn').onclick = () => scorerAuditDlg.close();
  previewDlg.querySelector('#ngClosePreview').onclick = () => previewDlg.close();
  previewDlg.querySelector('#ngClosePreviewBtn').onclick = () => previewDlg.close();

  // Mask Color Eyedropper Modal (for multi-color ID Mask region selection)
  const maskPickerDlg = document.createElement('dialog');
  maskPickerDlg.id = 'ngMaskPickerDialog';
  maskPickerDlg.className = 'ng-modal';
  maskPickerDlg.style.maxWidth = '680px';
  maskPickerDlg.innerHTML = `
    <div class="dialog-top">
      <h2 id="ngMaskPickerTitle">💧 点击 Mask 图片吸取目标部件颜色</h2>
      <button type="button" id="ngMaskPickerClose">×</button>
    </div>
    <p style="font-size:12px;color:#94a3b8;margin:8px 0">在下方多色 ID Mask 图上直接点击你要拆出的部件颜色区域：</p>
    <div style="display:flex;justify-content:center;align-items:center;background:#090d16;border:1px solid #28354d;border-radius:8px;padding:8px;max-height:66vh;overflow:auto">
      <canvas id="ngMaskPickerCanvas" style="max-width:100%;max-height:60vh;cursor:crosshair"></canvas>
    </div>
  `;
  document.body.append(maskPickerDlg);
  maskPickerDlg.querySelector('#ngMaskPickerClose').onclick = () => maskPickerDlg.close();

  // Multi-Color ID Mask Auto-Split & Part Naming Modal
  const multiMaskDlg = document.createElement('dialog');
  multiMaskDlg.id = 'ngMultiMaskSplitDialog';
  multiMaskDlg.innerHTML = `
    <div class="dialog-top">
      <h2 id="mmSplitTitle">🪄 多色块 Mask 自动识别与一键建拆件分支</h2>
      <button type="button" id="mmSplitCloseX">×</button>
    </div>
    <p id="mmSplitDesc" style="font-size:12px;color:#94a3b8;margin:6px 0 8px">
      已自动聚类剔除抗锯齿杂色并识别出以下色块分区（左侧预览为该色块对应原画高亮区域）。请确认每个色块的部件名称，一键生成全部「拆图 + Tripo 建模」分支：
    </p>
    <div class="mm-region-list" id="mmRegionList"></div>
    <div style="display:flex;align-items:center;justify-content:space-between;gap:10px;flex-wrap:wrap;margin-bottom:8px">
      <button type="button" id="mmPickExtraBtn" class="ng-btn">💧 在图上手动点击补充微小色块…</button>
      <label style="display:inline-flex;align-items:center;gap:6px;font-size:12px;color:#cbd5e1;cursor:pointer">
        <input type="checkbox" id="mmReplaceEmptyChk" checked>
        <span id="mmReplaceEmptyLbl">自动清理画布原有的空白未生成拆件节点</span>
      </label>
    </div>
    <label style="display:flex;align-items:center;gap:7px;font-size:12px;color:#5eead4;margin-bottom:12px;cursor:pointer;padding:6px 9px;border-radius:7px;background:rgba(13,148,136,0.12);border:1px solid rgba(45,212,191,0.32)">
      <input type="checkbox" id="mmWithPartDesignChk">
      <span id="mmWithPartDesignLbl">先插入「拆分件细化」前置节点（两阶段流程：先逐件拆出与细化，满意后再生成正交四视图）</span>
    </label>
    <div class="dialog-actions" style="justify-content:flex-end;gap:8px">
      <button type="button" id="mmCancelBtn" class="ng-btn">取消</button>
      <button type="button" id="mmConfirmGenerateBtn" class="ng-btn primary">✨ 一键生成拆件 + 3D 建模分支</button>
    </div>
  `;
  document.body.append(multiMaskDlg);

  // Live Interactive Parametric Body Proportion Studio Modal
  const propStudioDlg = document.createElement('dialog');
  propStudioDlg.id = 'ngProportionStudioDialog';
  propStudioDlg.innerHTML = `
    <div class="dialog-top">
      <h2 id="propStudioTitle">🧍 可视化体型与头身比实时设计器</h2>
      <button type="button" id="propStudioCloseX">×</button>
    </div>
    <div class="prop-studio-layout">
      <div class="prop-preview-col">
        <div class="prop-preview-stage" id="propPreviewStage" data-theme="light">
          <img id="propUnderlayImg" class="prop-underlay-img" alt="" hidden style="opacity:0.36">
          <canvas id="propStudioCanvas" width="560" height="560"></canvas>
        </div>
        <div style="display:flex;align-items:center;justify-content:space-between;gap:8px;flex-wrap:wrap;font-size:11.5px;color:#94a3b8">
          <div style="display:flex;gap:5px">
            <button type="button" class="ng-pill active" data-prop-theme="light" id="propThemeLightBtn">⬜ 标准白底 (AI导出同款)</button>
            <button type="button" class="ng-pill" data-prop-theme="blueprint" id="propThemeDarkBtn">🟦 蓝图深色</button>
          </div>
          <label style="display:inline-flex;align-items:center;gap:5px;cursor:pointer;color:#cbd5e1">
            <input type="checkbox" id="propShowUnderlayChk">
            <span id="propUnderlayLbl">叠底主立绘对比</span>
            <input type="range" id="propUnderlayOpacity" min="0.15" max="0.80" step="0.05" value="0.36" style="width:64px" hidden>
          </label>
        </div>
        <div id="propLiveMetricBar" style="font-size:11.5px;color:#5eead4;background:rgba(13,42,46,0.5);border:1px solid rgba(45,212,191,0.3);border-radius:7px;padding:6px 10px"></div>
      </div>

      <div class="prop-controls-col">
        <div class="prop-enable-banner" id="propEnableBanner">
          <label style="display:flex;align-items:center;gap:8px;cursor:pointer;font-size:12.5px;color:#f8fafc">
            <input type="checkbox" id="propEnableChk" checked>
            <strong id="propEnableTitle">启用参数化体型强约束（导出此实时标尺图高权重约束 AI 与 3D）</strong>
          </label>
        </div>

        <div>
          <div style="font-size:11px;color:#94a3b8;margin-bottom:5px" id="propPresetHint">快速载入基础人设基底（载入后下方所有滑块均可自由微调）：</div>
          <div class="prop-archetype-pills" id="propArchetypePills"></div>
        </div>

        <div class="prop-slider-list" id="propSliderList"></div>

        <div style="display:flex;align-items:center;justify-content:space-between;gap:10px;background:#111827;border:1px solid #1e293b;border-radius:9px;padding:8px 12px;font-size:12px">
          <span id="propPoseLabel" style="color:#cbd5e1">标尺手臂姿态：</span>
          <div style="display:flex;gap:6px">
            <button type="button" class="ng-pill active" data-prop-pose="t">T-Pose 水平展臂</button>
            <button type="button" class="ng-pill" data-prop-pose="a">A-Pose 40°斜展臂</button>
          </div>
        </div>
      </div>
    </div>
    <div class="dialog-actions" style="margin-top:14px;justify-content:space-between;flex-wrap:wrap;gap:8px">
      <button type="button" id="propDownloadPngBtn" class="ng-btn">⬇ 导出当前比例标尺图 (.png)</button>
      <div style="display:flex;gap:8px">
        <button type="button" id="propCancelBtn" class="ng-btn">取消</button>
        <button type="button" id="propApplyBtn" class="ng-btn primary">💾 应用此体型比例</button>
      </div>
    </div>
  `;
  document.body.append(propStudioDlg);

  // Zero-Credit Import Existing Tripo Model Modal
  const importTripoDlg = document.createElement('dialog');
  importTripoDlg.id = 'ngImportTripoDialog';
  importTripoDlg.style.maxWidth = '560px';
  importTripoDlg.style.width = '92vw';
  importTripoDlg.innerHTML = `
    <div class="dialog-top">
      <h2 id="impTripoTitle">📥 从 Tripo 直接导入已生成模型（0 积分免重跑）</h2>
      <button type="button" id="impTripoCloseX">×</button>
    </div>
    <p id="impTripoDesc" style="font-size:12px;color:#94a3b8;margin:6px 0 10px;line-height:1.5">
      已在 Tripo 生成完毕但未自动入库的部件，可直接从下方列表选中并一键导出 FBX 接入当前节点（不消耗任何积分）：
    </p>
    <div id="impTripoAssetList" style="display:flex;flex-direction:column;gap:7px;max-height:310px;overflow-y:auto;padding:4px 2px;margin-bottom:10px"></div>
    <label style="display:flex;flex-direction:column;gap:4px;font-size:11.5px;color:#cbd5e1;margin-bottom:12px">
      <span id="impTripoManualLbl">或直接粘贴 Tripo 模型链接 / UUID（留空则使用上方选中的模型）：</span>
      <input type="text" id="impTripoManualInput" placeholder="https://studio.tripo3d.ai/workspace/generate/xxxxxxxx-xxxx-..." style="background:#0f172a;border:1px solid #334155;border-radius:7px;padding:7px 10px;color:#f8fafc;font-size:12px">
    </label>
    <div class="dialog-actions" style="justify-content:space-between;gap:8px">
      <button type="button" id="impTripoRefreshBtn" class="ng-btn">↻ 刷新 Tripo 列表</button>
      <div style="display:flex;gap:8px">
        <button type="button" id="impTripoCancelBtn" class="ng-btn">取消</button>
        <button type="button" id="impTripoConfirmBtn" class="ng-btn emerald">📥 立即导出并接入此节点</button>
      </div>
    </div>
  `;
  document.body.append(importTripoDlg);

  // Batch & Selective Multi-View Export Modal
  const exportViewsDlg = document.createElement('dialog');
  exportViewsDlg.id = 'ngExportViewsDialog';
  exportViewsDlg.className = 'ng-modal';
  exportViewsDlg.style.maxWidth = '560px';
  exportViewsDlg.style.width = '92vw';
  exportViewsDlg.innerHTML = `
    <div class="dialog-top">
      <h2 id="expViewsTitle">📤 批量 / 选择导出多视图 (.zip)</h2>
      <button type="button" id="expViewsCloseX">×</button>
    </div>
    <p id="expViewsDesc" style="font-size:12px;color:#94a3b8;margin:6px 0 10px;line-height:1.5">
      勾选需要导出的拆图或全身三视图节点，一键打包为标准 ZIP 存入导出目录（单选 1 个节点时直接导出平铺图片，多选时按部件分子文件夹归档）：
    </p>
    <div style="display:flex;align-items:center;justify-content:space-between;gap:8px;flex-wrap:wrap;margin-bottom:8px">
      <div style="display:flex;gap:6px;flex-wrap:wrap">
        <button type="button" id="expViewsSelectAllBtn" class="ng-pill">全选有图节点</button>
        <button type="button" id="expViewsSelectCanvasBtn" class="ng-pill" hidden>仅勾选画布选中节点</button>
        <button type="button" id="expViewsClearBtn" class="ng-pill">清空勾选</button>
      </div>
      <span id="expViewsCountHint" style="font-size:11.5px;color:#67e8f9;font-weight:600"></span>
    </div>
    <div id="expViewsNodeList" style="display:flex;flex-direction:column;gap:6px;max-height:300px;overflow-y:auto;padding:4px 2px;margin-bottom:10px"></div>
    <label style="display:flex;align-items:center;gap:7px;font-size:12px;color:#cbd5e1;margin-bottom:14px;cursor:pointer">
      <input type="checkbox" id="expViewsIncludeRefsChk">
      <span id="expViewsIncludeRefsLbl">同时包含已上传的主立绘 / Mask 遮罩 / 画风参考原图</span>
    </label>
    <div class="dialog-actions" style="justify-content:space-between;gap:8px;flex-wrap:wrap">
      <button type="button" id="expViewsQuickSelectedBtn" class="ng-btn cyan" hidden>⚡ 仅导出当前选中节点</button>
      <div style="display:flex;gap:8px;margin-left:auto">
        <button type="button" id="expViewsCancelBtn" class="ng-btn">取消</button>
        <button type="button" id="expViewsConfirmBtn" class="ng-btn emerald">📦 打包导出勾选视图 (.zip)</button>
      </div>
    </div>
  `;
  document.body.append(exportViewsDlg);

  // Save Template / Save Branch Dialog
  const savePresetDlg = document.createElement('dialog');
  savePresetDlg.id = 'ngSavePresetDialog';
  savePresetDlg.className = 'ng-modal';
  savePresetDlg.innerHTML = `
    <form id="ngSavePresetForm">
      <div class="dialog-top"><h2 id="ngSavePresetTitle">保存预设</h2><button type="button" id="ngCancelSavePreset">×</button></div>
      <p id="ngSavePresetSummary" style="color:#94a3b8;font-size:12px;margin:8px 0 12px"></p>
      <label class="ng-field" style="margin-bottom:10px">
        <span>预设名称</span>
        <input type="text" id="ngPresetNameInput" class="ng-input" maxlength="60" required placeholder="例如：高精双马尾分支 / 二次元七件套全流程">
      </label>
      <label class="ng-field" style="margin-bottom:10px">
        <span>备注说明（可选，显示在空格搜索列表中）</span>
        <input type="text" id="ngPresetDescInput" class="ng-input" maxlength="160" placeholder="例如：2K挖空四视图 + H3.5 300万面 8K去高光">
      </label>
      <label id="ngTplSelectedOnlyWrap" style="display:none;align-items:center;gap:7px;font-size:12px;color:#ffd8a8;margin-bottom:12px;cursor:pointer">
        <input type="checkbox" id="ngTplSelectedOnlyCheck">
        <span id="ngTplSelectedOnlyLabel">仅将当前框选的节点与内部连线存为模板（取消勾选则保存整张画布）</span>
      </label>
      <label id="ngAutoPairWrap" style="display:flex;align-items:center;gap:7px;font-size:12px;color:#cbd5e1;margin-bottom:14px;cursor:pointer">
        <input type="checkbox" id="ngAutoPairCheck" checked>
        <span>自动连带打包同分支关联的「拆图 ↔ 建模」配对节点</span>
      </label>
      <div class="dialog-actions" style="justify-content:flex-end">
        <button type="button" id="ngCancelSavePresetBtn" class="ng-btn">取消</button>
        <button type="submit" class="ng-btn primary">保存预设</button>
      </div>
    </form>
  `;
  document.body.append(savePresetDlg);

  // Preset Manager Dialog (Templates + Branches + JSON Export/Import)
  const manageDlg = document.createElement('dialog');
  manageDlg.id = 'ngManagePresetsDialog';
  manageDlg.className = 'ng-modal';
  manageDlg.innerHTML = `
    <div class="dialog-top"><h2>⚙ 管理自定义模板与分支预设</h2><button type="button" id="ngCloseManage">×</button></div>
    <div style="margin-top:12px">
      <div style="display:flex;align-items:center;justify-content:space-between">
        <strong style="font-size:13px;color:#93c5fd">🌟 我的整图模板</strong>
      </div>
      <div class="ng-preset-list" id="ngManageTemplateList"></div>
    </div>
    <div style="margin-top:16px">
      <div style="display:flex;align-items:center;justify-content:space-between">
        <strong style="font-size:13px;color:#fde68a">🌿 我的自定义分支预设（可在 Space 菜单快速插入）</strong>
      </div>
      <div class="ng-preset-list" id="ngManageBranchList"></div>
    </div>
    <div class="dialog-actions" style="margin-top:18px;justify-content:space-between;flex-wrap:wrap">
      <div style="display:flex;gap:8px">
        <button type="button" id="ngExportPresetsBtn" class="ng-btn">导出预设库 (.json)</button>
        <label class="ng-btn" style="cursor:pointer">导入预设库 (.json)<input type="file" id="ngImportPresetsInput" accept=".json" hidden></label>
      </div>
      <button type="button" id="ngCloseManageBtn" class="ng-btn primary">完成</button>
    </div>
  `;
  document.body.append(manageDlg);

  // Non-blocking Styled Confirmation Dialog (avoids Electron BaseWindow window.confirm freeze)
  const confirmDlg = document.createElement('dialog');
  confirmDlg.id = 'ngConfirmDialog';
  confirmDlg.className = 'ng-modal';
  confirmDlg.innerHTML = `
    <div class="dialog-top"><h2 id="ngConfirmTitle">确认操作</h2><button type="button" id="ngConfirmCloseX">×</button></div>
    <p id="ngConfirmMessage" style="color:#cbd5e1;font-size:12.5px;line-height:1.6;margin:12px 0 18px"></p>
    <div class="dialog-actions" style="justify-content:flex-end;gap:8px">
      <button type="button" id="ngConfirmCancelBtn" class="ng-btn">取消</button>
      <button type="button" id="ngConfirmOkBtn" class="ng-btn primary">确定继续</button>
    </div>
  `;
  document.body.append(confirmDlg);

  function askConfirmDialog(title, message) {
    return new Promise(resolve => {
      confirmDlg.querySelector('#ngConfirmTitle').textContent = title;
      confirmDlg.querySelector('#ngConfirmMessage').textContent = message;
      confirmDlg.querySelector('#ngConfirmCancelBtn').textContent = tr('取消', 'Cancel');
      confirmDlg.querySelector('#ngConfirmOkBtn').textContent = tr('确认切换', 'Confirm');
      const finish = ok => {
        confirmDlg.onclose = null;
        if (confirmDlg.open) confirmDlg.close();
        resolve(ok);
      };
      confirmDlg.querySelector('#ngConfirmCloseX').onclick = () => finish(false);
      confirmDlg.querySelector('#ngConfirmCancelBtn').onclick = () => finish(false);
      confirmDlg.querySelector('#ngConfirmOkBtn').onclick = () => finish(true);
      confirmDlg.onclose = () => resolve(false);
      confirmDlg.showModal();
    });
  }

  const designPreviewDlg = document.createElement('dialog');
  designPreviewDlg.id = 'ngDesignPreviewDialog';
  designPreviewDlg.className = 'ng-modal';
  designPreviewDlg.style.maxWidth = '720px';
  designPreviewDlg.style.width = '92vw';
  designPreviewDlg.innerHTML = `
    <div class="dialog-top">
      <h2 id="ngDesignPrevTitle">🔍 拆分件母版设计图检视</h2>
      <button type="button" id="ngDesignPrevCloseX">×</button>
    </div>
    <div style="display:flex;align-items:center;justify-content:space-between;gap:8px;flex-wrap:wrap;margin:8px 0">
      <div id="ngDesignPrevRevBar" class="ng-rev-pills"></div>
      <div class="mv-bg-pills">
        <button type="button" class="ng-pill active" data-dp-bg="checker">🏁 棋盘格</button>
        <button type="button" class="ng-pill" data-dp-bg="black">⬛ 纯黑</button>
        <button type="button" class="ng-pill" data-dp-bg="white">⬜ 纯白</button>
        <button type="button" class="ng-pill" data-dp-bg="magenta">🟪 品红检白边</button>
      </div>
    </div>
    <div id="ngDesignPrevStage" class="mv-img-frame" data-bg="checker" style="height:56vh;min-height:280px;border-radius:10px;border:1px solid #334155">
      <img id="ngDesignPrevImg" alt="" style="max-width:100%;max-height:100%;object-fit:contain">
    </div>
    <div class="dialog-actions" style="margin-top:12px;justify-content:space-between;flex-wrap:wrap;gap:8px">
      <span id="ngDesignPrevMeta" style="font-size:11.5px;color:#94a3b8"></span>
      <div style="display:flex;gap:8px">
        <button type="button" id="ngDesignPrevUploadBtn" class="ng-btn">📂 上传手绘覆盖新版本</button>
        <button type="button" id="ngDesignPrevDownloadBtn" class="ng-btn emerald">⬇ 导出当前 PNG</button>
        <button type="button" id="ngDesignPrevCloseBtn" class="ng-btn primary">关闭</button>
      </div>
    </div>
  `;
  document.body.append(designPreviewDlg);
  bindImageZoom(designPreviewDlg.querySelector('#ngDesignPrevImg'), () => designPreviewDlg.querySelector('#ngDesignPrevTitle').textContent);
  designPreviewDlg.querySelector('#ngDesignPrevCloseX').onclick = () => designPreviewDlg.close();
  designPreviewDlg.querySelector('#ngDesignPrevCloseBtn').onclick = () => designPreviewDlg.close();
  for (const bgBtn of designPreviewDlg.querySelectorAll('[data-dp-bg]')) {
    bgBtn.onclick = () => {
      const bg = bgBtn.dataset.dpBg || 'checker';
      const stg = designPreviewDlg.querySelector('#ngDesignPrevStage');
      if (stg) {
        stg.style.background = bg === 'black' ? '#05070c' : bg === 'white' ? '#ffffff' : bg === 'magenta' ? '#ff00aa' : '';
      }
      for (const b of designPreviewDlg.querySelectorAll('[data-dp-bg]')) b.classList.toggle('active', b === bgBtn);
    };
  }

  const hiddenImgPicker = document.createElement('input');
  hiddenImgPicker.type = 'file';
  hiddenImgPicker.accept = '.png,.jpg,.jpeg,.webp';
  hiddenImgPicker.hidden = true;
  root.append(hiddenImgPicker);

  const $ = s => root.querySelector(s) || document.querySelector(s);
  const stageEl = $('#ngStage');
  const flowPanel = $('#ngAgentFlow');
  const worldEl = $('#ngWorld');
  const svgEl = $('#ngEdgesSvg');
  const nodesLayer = $('#ngNodesLayer');
  const boxSelectEl = $('#ngBoxSelect');
  const footerHintEl = $('#ngFooterHint');
  const navToggleEl = $('#ngNavToggle');
  const quickMenuEl = $('#ngQuickMenu');
  const quickSearchEl = $('#ngQuickSearch');
  const quickListEl = $('#ngQuickList');
  const quickFilterTagEl = $('#ngQuickFilterTag');
  const ctxMenuEl = $('#ngCtxMenu');

  const DEFAULT_FOOTER = '左键拖拽空白：框选节点（Shift 加选 / Ctrl 减选）· 右键节点或选区：存模板/存分支/添加/删除 · 中键或右键拖拽：平移画布 · Space / Shift+A 快速添加';

  const blobUrls = new Map();
  const decodedImgCache = new Map(); // sha256|maxDim -> Promise<{width,height,rgba,blocks?}>
  const selectedNodeIds = new Set();
  const undoStack = [];
  const redoStack = [];
  let userPresets = {version: 1, templates: [], branches: []};

  let pendingUploadTarget = null; // { nodeId, viewKey? }
  let activeMode = 'canvas';
  let pendingCanvasRender = false;
  let canvasLeftTool = 'box'; // 'box' (Blender default left-drag marquee) | 'pan'
  let frontNodeId = '';
  let lastMouseClient = {x: 560, y: 340};
  let ctxOpenClient = {x: 560, y: 340};

  function bringNodeToFront(nodeId) {
    if (!nodeId) return;
    frontNodeId = nodeId;
    for (const el of nodesLayer.querySelectorAll('.ng-node')) {
      el.classList.toggle('is-front', el.dataset.nodeId === frontNodeId);
    }
  }

  function measureDomNodeSizes() {
    const map = new Map();
    for (const el of nodesLayer.querySelectorAll('.ng-node')) {
      const nid = el.dataset.nodeId;
      if (!nid) continue;
      if (el.offsetWidth > 80 && el.offsetHeight > 60) {
        map.set(nid, {width: el.offsetWidth, height: el.offsetHeight});
      }
    }
    return map;
  }

  function autoLayoutCanvas({fit = true, pushUndoSnap = true, silent = false} = {}) {
    const g = currentGraph();
    if (!g.nodes.length) return;
    if (pushUndoSnap) pushUndo();
    const measured = measureDomNodeSizes();
    const compact = Boolean(g.compactPreviewMode);
    autoLayoutNodeGraph(g, {
      measuredSizes: measured,
      compact,
      colGap: compact ? 64 : 76,
      rowGap: compact ? 30 : 44,
    });
    hooks.changed();
    render();
    if (fit) {
      requestAnimationFrame(() => fitCanvas(false));
    }
    if (!silent) {
      hooks.toast(tr('📐 已自动按流水线列整理全部节点，彻底消除重叠！', '📐 Auto-arranged all nodes with zero overlap!'), 2400);
    }
  }

  function resolveCanvasOverlaps({fit = false} = {}) {
    if (!flowPanel.hidden) return 0;
    const g = currentGraph();
    if (g.nodes.length < 2) return 0;
    const measured = measureDomNodeSizes();
    const compact = Boolean(g.compactPreviewMode);
    const moved = resolveNodeOverlaps(g, {
      measuredSizes: measured,
      compact,
      minGapY: compact ? 26 : 38,
    });
    if (moved > 0) {
      hooks.changed();
      render();
    }
    if (fit) {
      requestAnimationFrame(() => fitCanvas(false));
    }
    return moved;
  }

  function toggleCompactPreviewMode(forceVal = null) {
    const g = currentGraph();
    const next = forceVal === null ? !Boolean(g.compactPreviewMode) : Boolean(forceVal);
    g.compactPreviewMode = next;
    hooks.changed();
    render();
    requestAnimationFrame(() => {
      const measured = measureDomNodeSizes();
      autoLayoutNodeGraph(g, {
        measuredSizes: measured,
        compact: next,
        colGap: next ? 64 : 76,
        rowGap: next ? 30 : 44,
      });
      hooks.changed();
      render();
      requestAnimationFrame(() => fitCanvas(false));
    });
    hooks.toast(
      next
        ? tr('👁️ 已切换为「紧凑看图模式」：隐藏参数表单，一屏清晰对比全部生成效果图！', '👁️ Compact Preview Mode ON: forms hidden to inspect all generated previews cleanly!')
        : tr('📝 已恢复完整参数编辑模式并自动排开节点间距', '📝 Full parameter view restored & rows spaced cleanly'),
      2800
    );
  }

  if (navToggleEl) {
    navToggleEl.addEventListener('pointerdown', ev => ev.stopPropagation());
    navToggleEl.addEventListener('click', ev => {
      const btn = ev.target.closest('[data-nav-tool]');
      if (!btn) return;
      canvasLeftTool = btn.dataset.navTool === 'pan' ? 'pan' : 'box';
      for (const b of navToggleEl.querySelectorAll('[data-nav-tool]')) {
        b.classList.toggle('active', b === btn);
      }
      stageEl.classList.toggle('pan-tool', canvasLeftTool === 'pan');
    });
  }

  // Interactive gesture states
  let panDrag = null;
  let nodeDrag = null; // { startWorldX, startWorldY, moved, clickedId, additive, initialPositions: Map<id,{x,y}> }
  let wireDrag = null; // { dir: 'out'|'in', nodeId, portId, kind, x, y, startClientX, startClientY, unpluggedEdge? }
  let boxSelectDrag = null; // { startClientX, startClientY, curClientX, curClientY, additive }
  let boxSelectArmed = false; // Blender 'B' key armed
  let knifeDrag = null; // { pointsWorld: [[x,y], ...], cutEdgeIds: Set<string> }
  let grabState = null; // Blender 'G' key free move { startWorldX, startWorldY, initialPositions: Map<id,{x,y}> }
  let rightClickTrack = null; // { startX, startY, nodeId }

  // Quick menu state
  let quickMenuContext = null; // { worldX, worldY, wireFrom?: { dir:'out'|'in', nodeId, portId, kind } }
  let quickFilteredItems = [];
  let quickActiveIdx = 0;
  let saveModalMode = 'template'; // 'template' | 'branch'
  const tripoExecutingIds = new Set();
  const tripoLockedIds = new Set();
  const live2dBusyIds = new Set();
  const modelingBusy = () => Boolean(hooks.session?.()?.isModelingBusy?.());
  const canDispatchLive2D = () => !live2dBusyIds.size && !agentBusy() && !modelingBusy()
    && (hooks.session?.()?.canDispatchLive2D?.() ?? true);
  let live2dQueueTimer;
  const live2dQueue = createLive2DQueue({
    getProject: () => hooks.get().project,
    canDispatch: canDispatchLive2D,
    dispatch: ids => hooks.requestGraphViews(ids, {stage: 'views', forceNewSession: true}),
    notify: message => hooks.toast(message, 5200),
    onChange: jobs => {
      clearTimeout(live2dQueueTimer);
      if (jobs[0]?.status === 'queued') live2dQueueTimer = setTimeout(drainLive2DQueue, 500);
      window.dispatchEvent(new CustomEvent('morphogem-live2d-queue-change', {detail: jobs}));
      render();
    },
  });

  async function drainLive2DQueue() {
    try {
      await live2dQueue.tick();
    } finally {
      clearTimeout(live2dQueueTimer);
      if (live2dQueue.list()[0]?.status === 'queued') live2dQueueTimer = setTimeout(drainLive2DQueue, 750);
    }
  }

  function requestLive2D(ids) {
    try {
      const immediate = canDispatchLive2D() && !live2dQueue.list().length;
      live2dQueue.enqueue(ids);
      if (immediate) return drainLive2DQueue();
      hooks.toast(tr('2.5D 已排队。当前任务结束并同步后自动派发，可在任务中心取消。', '2.5D queued. It will start after the current task syncs. Cancel it in the task center.'), 6000);
    } catch (error) {
      hooks.toast(error.message || String(error), 5200);
    }
  }

  function getAgentLockState() {
    return hooks.session?.()?.getNodeLockState?.() || {active: false, status: 'idle', lockedNodeIds: [], targetNodeIds: []};
  }

  function isNodeLocked(nodeId) {
    if (!nodeId) return false;
    if (tripoLockedIds.has(nodeId)) return true;
    const al = getAgentLockState();
    return Boolean(al.active && Array.isArray(al.lockedNodeIds) && al.lockedNodeIds.includes(nodeId));
  }

  function isEdgeLocked(edge) {
    if (!edge) return false;
    return isNodeLocked(edge.toNode);
  }

  function hasAnyLockedNode() {
    if (tripoLockedIds.size > 0) return true;
    const al = getAgentLockState();
    return Boolean(al.active && al.lockedNodeIds?.length > 0);
  }

  async function unlockSpecificNodes(nodeIds = []) {
    const ids = Array.isArray(nodeIds) ? nodeIds.filter(Boolean) : [];
    let clearedLocalTripo = false;
    if (!ids.length) {
      if (tripoExecutingIds.size || tripoLockedIds.size) {
        tripoExecutingIds.clear();
        tripoLockedIds.clear();
        for (const n of currentGraph().nodes) {
          if (n?.data?.runtimeStatus) n.data.runtimeStatus = '';
        }
        clearedLocalTripo = true;
      }
      await hooks.session?.()?.cancelActiveRequest?.();
    } else {
      const g = currentGraph();
      for (const id of ids) {
        if (tripoExecutingIds.delete(id)) clearedLocalTripo = true;
        if (tripoLockedIds.delete(id)) clearedLocalTripo = true;
        const n = getNode(g, id);
        if (n?.data?.runtimeStatus) n.data.runtimeStatus = '';
      }
      if (clearedLocalTripo) recomputeTripoLocks();
      const al = getAgentLockState();
      if (al.active) {
        await hooks.session?.()?.unlockNodes?.(ids);
      } else if (clearedLocalTripo) {
        hooks.toast(tr('🔓 已解除该节点的锁定状态', '🔓 Node lock cleared'));
      }
    }
    render();
  }

  function sanitizeZipSeg(raw, fallback = 'part') {
    const cleaned = String(raw || '')
      .replace(/[\\/:*?"<>|\x00-\x1f]+/g, '_')
      .replace(/\s+/g, '_')
      .replace(/^\.+|\.+$/g, '')
      .replace(/^_+|_+$/g, '')
      .slice(0, 48);
    return cleaned || fallback;
  }

  function extFromDocPath(docPath, mime = '') {
    if (/\.webp$/i.test(docPath || '') || mime === 'image/webp') return 'webp';
    if (/\.jpe?g$/i.test(docPath || '') || mime === 'image/jpeg') return 'jpg';
    return 'png';
  }

  function guideLabel(node, filename = false) {
    const count = getViewKeysForNode(node).length;
    if (count === 3) return filename ? tr('全身比例三视图', 'full_body_guide') : tr('全身合体比例三视图', 'Full-Body 3-View Guide');
    return tr(`整机正交视图（${count} 张）`, filename ? `whole_${count}_views` : `Whole Model · ${count} Views`);
  }

  function exportViewNodesZip(nodeIds = null, {includeInputs = false} = {}) {
    const {project: p, files} = hooks.get();
    const g = ensureNodeGraph(p);
    const allViewNodes = g.nodes.filter(n => n.type === 'part_views' || n.type === 'balance_views');
    const targetSet = Array.isArray(nodeIds) && nodeIds.length ? new Set(nodeIds) : null;
    const chosenViewNodes = targetSet
      ? allViewNodes.filter(n => targetSet.has(n.id))
      : allViewNodes;

    const entries = {};
    let totalImages = 0;
    let exportedSetCount = 0;

    const readyChosen = chosenViewNodes.filter(vn => {
      const keys = getViewKeysForNode(vn);
      return keys.some(k => vn.data?.views?.[k]?.path && files.has(vn.data.views[k].path));
    });

    const singleFlatMode = readyChosen.length === 1 && !includeInputs && (!targetSet || targetSet.size === 1);
    const usedFolderNames = new Set();

    readyChosen.forEach((vn, idx) => {
      const keys = getViewKeysForNode(vn);
      const rawLabel = vn.type === 'balance_views'
        ? guideLabel(vn, true)
        : (vn.params?.partName || `part_${idx + 1}`);
      const safePart = sanitizeZipSeg(rawLabel, `part_${idx + 1}`);
      let folderName = `${String(idx + 1).padStart(2, '0')}_${safePart}`;
      let dup = 2;
      while (usedFolderNames.has(folderName)) {
        folderName = `${String(idx + 1).padStart(2, '0')}_${safePart}_${dup++}`;
      }
      usedFolderNames.add(folderName);

      let addedForNode = 0;
      for (const k of keys) {
        const doc = vn.data?.views?.[k];
        const bytes = doc?.path ? files.get(doc.path) : null;
        if (!bytes) continue;
        const ext = extFromDocPath(doc.path, doc.mime);
        const fileName = `${safePart}_${k}.${ext}`;
        const entryPath = singleFlatMode ? fileName : `${folderName}/${fileName}`;
        entries[entryPath] = bytes;
        addedForNode++;
        totalImages++;
      }
      if (addedForNode > 0) exportedSetCount++;
    });

    if (includeInputs) {
      const designNodes = g.nodes.filter(n => n.type === 'part_design' && n.data?.image?.path);
      designNodes.forEach((dn, dIdx) => {
        const doc = dn.data.image;
        const bytes = files.get(doc.path);
        if (!bytes) return;
        const ext = extFromDocPath(doc.path, doc.mime);
        const safePart = sanitizeZipSeg(dn.params?.partName || `part_design_${dIdx + 1}`, `part_design_${dIdx + 1}`);
        entries[`00_part_designs/${String(dIdx + 1).padStart(2, '0')}_${safePart}.${ext}`] = bytes;
        totalImages++;
      });
      const refNodes = g.nodes.filter(n => n.type === 'source_image' || n.type === 'mask_ref' || n.type === 'style_ref' || n.type === 'ratio_ref');
      refNodes.forEach((rn, rIdx) => {
        const doc = rn.data?.image;
        const bytes = doc?.path ? files.get(doc.path) : null;
        if (!bytes) return;
        const ext = extFromDocPath(doc.path, doc.mime);
        const tag = rn.type === 'source_image' ? 'source_concept' : rn.type === 'mask_ref' ? 'id_mask' : rn.type;
        entries[`00_references/${String(rIdx + 1).padStart(2, '0')}_${tag}.${ext}`] = bytes;
        totalImages++;
      });
    }

    // Also allow direct single/multi export when user right-clicks `part_design` node(s) specifically
    if (targetSet) {
      const selectedDesigns = g.nodes.filter(n => n.type === 'part_design' && targetSet.has(n.id) && n.data?.image?.path);
      selectedDesigns.forEach((dn, dIdx) => {
        const doc = dn.data.image;
        const bytes = files.get(doc.path);
        if (!bytes) return;
        const ext = extFromDocPath(doc.path, doc.mime);
        const safePart = sanitizeZipSeg(dn.params?.partName || `part_design_${dIdx + 1}`, `part_design_${dIdx + 1}`);
        const key = readyChosen.length > 0 ? `00_part_designs/${String(dIdx + 1).padStart(2, '0')}_${safePart}.${ext}` : `${safePart}_design.${ext}`;
        if (!entries[key]) {
          entries[key] = bytes;
          totalImages++;
        }
      });
    }

    if (totalImages === 0) {
      hooks.toast(tr('所选节点尚未生成或上传任何可导出的视图图片', 'No generated or uploaded view images found in selected nodes'));
      return false;
    }

    const safeProj = sanitizeZipSeg(p.name || 'character', 'character');
    let zipName;
    if (singleFlatMode) {
      const vn = readyChosen[0];
      const rawLabel = vn.type === 'balance_views'
        ? guideLabel(vn, true)
        : (vn.params?.partName || 'part');
      zipName = `${safeProj}_${sanitizeZipSeg(rawLabel, 'part')}_views.zip`;
    } else {
      zipName = `${safeProj}_views_${exportedSetCount || 1}sets_${totalImages}imgs.zip`;
    }

    const zipBytes = zipStoreBytes(entries);
    hooks.download?.(new Blob([zipBytes], {type: 'application/zip'}), zipName);
    hooks.toast(
      singleFlatMode
        ? tr(`✓ 已导出当前节点 ${totalImages} 张视图 → ${zipName}`, `✓ Exported ${totalImages} node views → ${zipName}`)
        : tr(`✓ 已批量导出 ${exportedSetCount} 组共 ${totalImages} 张图片 → ${zipName}`, `✓ Batch exported ${totalImages} images (${exportedSetCount} sets) → ${zipName}`)
    );
    return true;
  }

  function openExportViewsModal() {
    const {project: p, files} = hooks.get();
    const g = ensureNodeGraph(p);
    const viewNodes = g.nodes.filter(n => n.type === 'part_views' || n.type === 'balance_views');
    if (!viewNodes.length) {
      hooks.toast(tr('当前画布没有拆图或三视图节点', 'No view nodes on canvas'));
      return;
    }

    exportViewsDlg.querySelector('#expViewsTitle').textContent = tr('📤 批量 / 选择导出多视图 (.zip)', '📤 Batch / Selective Multi-View Export (.zip)');
    exportViewsDlg.querySelector('#expViewsDesc').textContent = tr(
      '勾选需要导出的拆图或全身三视图节点，一键打包为标准 ZIP 存入导出目录（单选 1 个节点时直接导出平铺图片，多选时按部件分子文件夹归档）：',
      'Select the view nodes to export as a clean ZIP archive (single node exports flat PNGs; multiple nodes organize into numbered part folders):'
    );
    exportViewsDlg.querySelector('#expViewsSelectAllBtn').textContent = tr('全选有图节点', 'Select All Ready');
    exportViewsDlg.querySelector('#expViewsClearBtn').textContent = tr('清空勾选', 'Clear');
    exportViewsDlg.querySelector('#expViewsIncludeRefsLbl').textContent = tr(
      '同时包含拆分件细化母版图 / 主立绘 / Mask 遮罩 / 画风参考原图',
      'Also include Part Design masters / Source Concept / Mask / Style reference images'
    );
    exportViewsDlg.querySelector('#expViewsCancelBtn').textContent = tr('取消', 'Cancel');
    exportViewsDlg.querySelector('#expViewsConfirmBtn').textContent = tr('📦 打包导出勾选视图 (.zip)', '📦 Export Checked Views (.zip)');

    const listEl = exportViewsDlg.querySelector('#expViewsNodeList');
    const countHint = exportViewsDlg.querySelector('#expViewsCountHint');
    const selCanvasBtn = exportViewsDlg.querySelector('#expViewsSelectCanvasBtn');
    const quickSelBtn = exportViewsDlg.querySelector('#expViewsQuickSelectedBtn');
    const includeRefsChk = exportViewsDlg.querySelector('#expViewsIncludeRefsChk');
    const confirmBtn = exportViewsDlg.querySelector('#expViewsConfirmBtn');

    const nodeEntries = viewNodes.map(vn => {
      const keys = getViewKeysForNode(vn);
      const loadedKeys = keys.filter(k => vn.data?.views?.[k]?.path && files.has(vn.data.views[k].path));
      return {
        node: vn,
        keys,
        loadedKeys,
        checked: loadedKeys.length > 0,
      };
    });

    const selectedReadyCanvasIds = nodeEntries
      .filter(it => selectedNodeIds.has(it.node.id) && it.loadedKeys.length > 0)
      .map(it => it.node.id);

    if (selectedReadyCanvasIds.length > 0) {
      selCanvasBtn.hidden = false;
      selCanvasBtn.textContent = tr(`仅勾选画布选中 (${selectedReadyCanvasIds.length})`, `Canvas Selected (${selectedReadyCanvasIds.length})`);
      quickSelBtn.hidden = false;
      quickSelBtn.textContent = tr(`⚡ 仅导出当前选中节点 (${selectedReadyCanvasIds.length})`, `⚡ Export Canvas Selected (${selectedReadyCanvasIds.length})`);
      quickSelBtn.onclick = () => {
        if (exportViewNodesZip(selectedReadyCanvasIds, {includeInputs: false})) {
          exportViewsDlg.close();
        }
      };
    } else {
      selCanvasBtn.hidden = true;
      quickSelBtn.hidden = true;
    }

    const syncSummary = () => {
      const checkedSets = nodeEntries.filter(x => x.checked && x.loadedKeys.length > 0);
      const imgSum = checkedSets.reduce((acc, x) => acc + x.loadedKeys.length, 0);
      countHint.textContent = tr(
        `已选 ${checkedSets.length} 组 · 共 ${imgSum} 张视图`,
        `${checkedSets.length} sets · ${imgSum} views selected`
      );
      confirmBtn.disabled = checkedSets.length === 0 && !includeRefsChk.checked;
    };

    const renderList = () => {
      listEl.replaceChildren();
      for (const item of nodeEntries) {
        const {node: vn, keys, loadedKeys} = item;
        const hasAny = loadedKeys.length > 0;
        const row = document.createElement('label');
        row.style.cssText = [
          'display:flex',
          'align-items:center',
          'justify-content:space-between',
          'gap:10px',
          'padding:8px 10px',
          'border-radius:8px',
          `cursor:${hasAny ? 'pointer' : 'not-allowed'}`,
          `opacity:${hasAny ? '1' : '0.52'}`,
          `background:${item.checked ? 'rgba(139,92,246,0.14)' : '#0f172a'}`,
          `border:1px solid ${item.checked ? 'rgba(167,139,250,0.6)' : '#1e293b'}`,
        ].join(';');

        const left = document.createElement('div');
        left.style.cssText = 'display:flex;align-items:center;gap:9px;min-width:0;flex:1';
        const chk = document.createElement('input');
        chk.type = 'checkbox';
        chk.checked = item.checked;
        chk.disabled = !hasAny;
        chk.onchange = () => {
          item.checked = chk.checked;
          renderList();
          syncSummary();
        };

        const titleSpan = document.createElement('span');
        titleSpan.style.cssText = 'font-size:12.5px;font-weight:600;color:#f8fafc;overflow:hidden;text-overflow:ellipsis;white-space:nowrap';
        titleSpan.textContent = vn.type === 'balance_views'
          ? `📐 ${guideLabel(vn)}`
          : `✂️ ${vn.params?.partName || vn.id}`;

        left.append(chk, titleSpan);
        if (selectedNodeIds.has(vn.id)) {
          const selTag = document.createElement('span');
          selTag.style.cssText = 'font-size:10px;padding:1px 5px;border-radius:4px;background:rgba(56,189,248,0.2);color:#7dd3fc;flex-shrink:0';
          selTag.textContent = tr('画布已选中', 'Selected');
          left.append(selTag);
        }

        const right = document.createElement('div');
        right.style.cssText = 'display:flex;align-items:center;gap:6px;flex-shrink:0';
        for (const k of loadedKeys.slice(0, 6)) {
          const u = fileUrl(vn.data?.views?.[k]);
          if (u) {
            const th = document.createElement('img');
            th.src = u;
            th.alt = k;
            th.style.cssText = 'width:24px;height:24px;object-fit:contain;border-radius:4px;background:#090d16;border:1px solid #334155';
            right.append(th);
          }
        }
        const statPill = document.createElement('span');
        statPill.style.cssText = hasAny
          ? 'font-size:11px;padding:2px 7px;border-radius:999px;background:rgba(16,185,129,0.2);color:#86efac;font-weight:600'
          : 'font-size:11px;padding:2px 7px;border-radius:999px;background:rgba(100,116,139,0.2);color:#94a3b8';
        statPill.textContent = `${loadedKeys.length}/${keys.length}`;
        right.append(statPill);

        row.append(left, right);
        listEl.append(row);
      }
      syncSummary();
    };

    exportViewsDlg.querySelector('#expViewsSelectAllBtn').onclick = () => {
      for (const it of nodeEntries) it.checked = it.loadedKeys.length > 0;
      renderList();
    };
    selCanvasBtn.onclick = () => {
      const set = new Set(selectedReadyCanvasIds);
      for (const it of nodeEntries) it.checked = set.has(it.node.id);
      renderList();
    };
    exportViewsDlg.querySelector('#expViewsClearBtn').onclick = () => {
      for (const it of nodeEntries) it.checked = false;
      renderList();
    };
    includeRefsChk.onchange = () => syncSummary();

    confirmBtn.onclick = () => {
      const chosenIds = nodeEntries.filter(x => x.checked && x.loadedKeys.length > 0).map(x => x.node.id);
      if (exportViewNodesZip(chosenIds, {includeInputs: Boolean(includeRefsChk.checked)})) {
        exportViewsDlg.close();
      }
    };

    renderList();
    if (!exportViewsDlg.open) exportViewsDlg.showModal();
  }

  exportViewsDlg.querySelector('#expViewsCloseX').onclick = () => exportViewsDlg.close();
  exportViewsDlg.querySelector('#expViewsCancelBtn').onclick = () => exportViewsDlg.close();

  function syncExecBanner() {
    const banner = $('#ngExecBanner');
    if (!banner) return;
    const al = getAgentLockState();
    const tripoCount = tripoExecutingIds.size;
    if (!al.active && al.status !== 'failed' && tripoCount === 0) {
      banner.hidden = true;
      return;
    }
    banner.hidden = false;
    const titleEl = $('#ngExecTitle');
    const msgEl = $('#ngExecMsg');
    const viewBtn = $('#ngExecViewPrompt');
    const cancelBtn = $('#ngExecCancel');

    if (al.status === 'failed') {
      banner.dataset.state = 'failed';
      titleEl.textContent = tr('⚠️ 上次 agy 会话执行中止', '⚠️ Previous agy session aborted');
      msgEl.textContent = al.error || tr('请检查 agy CLI 配置或节点输入后重试', 'Check agy CLI setup or node inputs and retry');
      viewBtn.hidden = false;
      viewBtn.textContent = tr('📺 打开会话控制台', '📺 Open Console');
      cancelBtn.hidden = false;
      cancelBtn.textContent = tr('关闭提示', 'Dismiss');
    } else if (al.active && (al.status === 'pending' || al.status === 'queued')) {
      banner.dataset.state = 'queued';
      const stMeta = AGY_SESSION_STAGES.find(s => s.id === al.stage);
      const stLbl = stMeta ? tr(stMeta.zh, stMeta.en) : (al.stage || 'agy');
      titleEl.textContent = tr(
        `⏳ [${stLbl}] agy 会话准备中（已锁定 ${al.lockedNodeIds.length} 个关联节点）`,
        `⏳ [${stLbl}] agy session queued (${al.lockedNodeIds.length} nodes locked)`
      );
      msgEl.textContent = al.message || tr('正在导出工程输入并启动独立会话…', 'Exporting inputs & starting isolated session...');
      viewBtn.hidden = false;
      viewBtn.textContent = tr('📺 打开会话控制台', '📺 Open Console');
      cancelBtn.hidden = false;
      cancelBtn.textContent = tr('⏹ 停止并解锁', '⏹ Stop & Unlock');
    } else if (al.active) {
      banner.dataset.state = 'running';
      const stMeta = AGY_SESSION_STAGES.find(s => s.id === al.stage);
      const stLbl = stMeta ? tr(stMeta.zh, stMeta.en) : (al.stage || 'agy');
      titleEl.textContent = tr(
        `⚡ [${stLbl}] agy 独立会话运行中（已锁定 ${al.lockedNodeIds.length} 个节点）`,
        `⚡ [${stLbl}] agy session running (${al.lockedNodeIds.length} nodes locked)`
      );
      msgEl.textContent = `${al.message || tr('正在通过 agy CLI 执行当前阶段…', 'Running current stage via agy CLI...')} · ${tr('可在右下角查看实时输出或强制停止', 'View live stream in console or stop')}`;
      viewBtn.hidden = false;
      viewBtn.textContent = tr('📺 打开会话控制台', '📺 Open Console');
      cancelBtn.hidden = false;
      cancelBtn.textContent = tr('⏹ 停止并解锁', '⏹ Stop & Unlock');
    } else if (tripoCount > 0) {
      banner.dataset.state = 'running';
      titleEl.textContent = tr(`🧊 Tripo 3D 建模执行中（${tripoCount} 个节点）`, `🧊 Tripo 3D Running (${tripoCount} nodes)`);
      msgEl.textContent = tr(
        `已局部锁定正在建模的分支（共 ${tripoLockedIds.size} 个节点），画布其余节点可自由编辑`,
        `Locally locked ${tripoLockedIds.size} branch nodes; other nodes remain editable`
      );
      viewBtn.hidden = true;
      cancelBtn.hidden = false;
      cancelBtn.textContent = tr('🔓 强制解除锁定', '🔓 Force Unlock');
    }
  }

  // --- Presets Persistence (Disk API + localStorage backup) ---
  function readLocalPresetsBackup() {
    try {
      const raw = JSON.parse(localStorage.getItem(LOCAL_PRESET_KEY) || '{}');
      return {
        version: 1,
        templates: Array.isArray(raw.templates) ? raw.templates : [],
        branches: Array.isArray(raw.branches) ? raw.branches : [],
      };
    } catch {
      return {version: 1, templates: [], branches: []};
    }
  }

  async function loadUserPresets() {
    const local = readLocalPresetsBackup();
    try {
      const res = await fetch('/api/node-graph/presets');
      if (res.ok) {
        const remote = await res.json();
        const mergeById = (a, b) => {
          const map = new Map();
          for (const item of [...a, ...b]) if (item?.id) map.set(item.id, item);
          return [...map.values()];
        };
        userPresets = {
          version: 1,
          templates: mergeById(local.templates, remote.templates || []),
          branches: mergeById(local.branches, remote.branches || []),
        };
        try { localStorage.setItem(LOCAL_PRESET_KEY, JSON.stringify(userPresets)); } catch {}
        refreshTemplateSelect();
        return;
      }
    } catch {
      // fallback to localStorage
    }
    userPresets = local;
    refreshTemplateSelect();
  }

  async function persistUserPresets() {
    try { localStorage.setItem(LOCAL_PRESET_KEY, JSON.stringify(userPresets)); } catch {}
    try {
      await fetch('/api/node-graph/presets', {
        method: 'PUT',
        headers: {'Content-Type': 'application/json'},
        body: JSON.stringify(userPresets),
      });
    } catch {
      // ignore if offline static preview
    }
    refreshTemplateSelect();
  }

  function refreshTemplateSelect() {
    const sel = $('#ngTemplateSelect');
    if (!sel) return;
    const activePreset = currentGraph()?.preset || 'unified_hybrid_pipeline';
    sel.replaceChildren();

    const grpBuiltin = document.createElement('optgroup');
    grpBuiltin.label = tr('内置标准模板', 'Built-in Templates');
    const builtins = [
      ['unified_hybrid_pipeline', tr('✨ 综合流程：智能拆件（柔体→Tripo · 硬表面→Blender白模+Tripo上色 · 推荐）', '✨ Unified Hybrid: Smart Split (Soft→Tripo · Hard→Blender Clay+Tripo · Recommended)')],
      ['blender_mcp_auto_pipeline', tr('🧊 高级节点：整机六视图 → 自动拆件审计 → 六视图 → 三阶建模闭环', '🧊 Advanced Nodes: Whole 6-Views → Auto-Split Audit → Part 6-Views → Scored Loop')],
      ['split_refine_pipeline', tr('高级节点：先拆件细化 → 再多视图', 'Advanced Nodes: Part Split & Refine → Multi-View')],
      ['standard_split', tr('角色标准三件套（裸脸 + 头发 + 身体 · 手动 Tripo）', 'Standard Character Split (Face + Hair + Body · Manual Tripo)')],
      ['deluxe_composite', tr('豪华多件复合（6 部件 · 手动 Tripo）', 'Deluxe 6-Part Composite (Manual Tripo)')],
      ['mask_custom_split', tr('Mask 遮罩精准拆件（主立绘 + Mask）', 'Mask-Guided Part Extraction (Concept + Mask)')],
      ['single_prop', tr('自由单件 / 道具', 'Standalone Prop / Weapon')],
      ['live2d_25d_vtuber', tr('🎭 2.5D Live2D 皮套与 Cubism PSD', '🎭 2.5D Live2D Avatar & Cubism PSD')],
      ['hybrid_3d_and_25d', tr('✨ 一图双出：3D 合体 + 2.5D 皮套', '✨ Dual Pipeline: 3D Assembly + 2.5D Live2D')],
    ];
    for (const [val, text] of builtins) {
      const opt = document.createElement('option');
      opt.value = val;
      opt.textContent = text;
      grpBuiltin.append(opt);
    }
    sel.append(grpBuiltin);

    if (userPresets.templates.length) {
      const grpCustom = document.createElement('optgroup');
      grpCustom.label = tr('🌟 我的自定义模板', '🌟 My Saved Templates');
      for (const tpl of userPresets.templates) {
        const opt = document.createElement('option');
        opt.value = `custom:${tpl.id}`;
        opt.textContent = `★ ${tpl.name}`;
        grpCustom.append(opt);
      }
      sel.append(grpCustom);
    }

    const enabledMods = (globalThis.__morphogemLoadedMods || []).filter(m => m.enabled && m.templates?.length);
    if (enabledMods.length) {
      const grpMod = document.createElement('optgroup');
      grpMod.label = tr('🧩 已启用 Mod 扩展模板', '🧩 Enabled Mod Templates');
      for (const mod of enabledMods) {
        for (const tpl of mod.templates) {
          const opt = document.createElement('option');
          opt.value = tpl.id; // starts with 'mod:'
          opt.textContent = `🧩 [${mod.name}] ${tpl.name}`;
          grpMod.append(opt);
        }
      }
      sel.append(grpMod);
    }

    const exists = [...sel.querySelectorAll('option')].some(o => o.value === activePreset);
    sel.value = exists ? activePreset : 'unified_hybrid_pipeline';

    // Sync New Project dialog's template dropdown with Mod templates too!
    const newProjSel = document.querySelector('#newProjectGraphPreset');
    if (newProjSel) {
      for (const oldGrp of [...newProjSel.querySelectorAll('optgroup[data-mod-group="1"]')]) oldGrp.remove();
      if (enabledMods.length) {
        const grpNew = document.createElement('optgroup');
        grpNew.label = '🧩 已启用 Mod 扩展模板';
        grpNew.dataset.modGroup = '1';
        for (const mod of enabledMods) {
          for (const tpl of mod.templates) {
            const opt = document.createElement('option');
            opt.value = tpl.id;
            opt.textContent = `🧩 [${mod.name}] ${tpl.name}`;
            grpNew.append(opt);
          }
        }
        newProjSel.append(grpNew);
      }
    }
  }

  function refreshGlobalRatioSelect() {
    const sel = $('#ngGlobalRatioSelect');
    const editBtn = $('#ngEditProportionBtn');
    if (!sel) return;
    const g = currentGraph();
    const spec = ensureGraphProportionSpec(g);
    const curVal = spec.enabled ? (spec.archetype || 'custom') : 'keep';
    sel.replaceChildren();
    for (const preset of PROPORTION_ARCHETYPES) {
      const opt = document.createElement('option');
      opt.value = preset.id;
      opt.textContent = tr(preset.zh, preset.en);
      sel.append(opt);
    }
    const exists = PROPORTION_ARCHETYPES.some(p => p.id === curVal);
    sel.value = exists ? curVal : (spec.enabled ? 'custom' : 'keep');
    if (editBtn) {
      editBtn.textContent = spec.enabled
        ? tr(`🧍 调体型 (${spec.headRatio}H·肩${spec.shoulderWidth}×)`, `🧍 Body (${spec.headRatio}H·Shld ${spec.shoulderWidth}×)`)
        : tr('🧍 实时调体型图', '🧍 Body Designer');
    }
  }

  // --- Undo / Redo Snapshot Stack ---
  function snapshotState(g) {
    return JSON.stringify({
      preset: g.preset || 'standard_split',
      headBodyRatio: g.headBodyRatio || 'keep',
      customHeadBodyRatio: g.customHeadBodyRatio ?? 6.8,
      proportionSpec: ensureGraphProportionSpec(g),
      modMeta: g.modMeta || null,
      nodes: g.nodes,
      edges: g.edges,
    });
  }

  function pushUndo() {
    const g = currentGraph();
    const snap = snapshotState(g);
    if (undoStack.length && undoStack[undoStack.length - 1] === snap) return;
    undoStack.push(snap);
    if (undoStack.length > 40) undoStack.shift();
    redoStack.length = 0;
    syncToolbarButtons();
  }

  function canApplySnapshotSafely(snapStr) {
    if (!hasAnyLockedNode()) return true;
    const g = currentGraph();
    const parsed = JSON.parse(snapStr);
    const allLocked = new Set([...tripoLockedIds, ...(getAgentLockState().lockedNodeIds || [])]);
    for (const lid of allLocked) {
      const curNode = getNode(g, lid);
      const nextNode = getNode(parsed, lid);
      if (!curNode || !nextNode) return false;
      if (nodeInputStamp(g, lid) !== nodeInputStamp(parsed, lid)) return false;
    }
    return true;
  }

  function applySnapshot(snapStr) {
    const parsed = JSON.parse(snapStr);
    const g = currentGraph();
    const allLocked = new Set([...tripoLockedIds, ...(getAgentLockState().lockedNodeIds || [])]);
    const preservedData = new Map();
    for (const lid of allLocked) {
      const curNode = getNode(g, lid);
      if (curNode) preservedData.set(lid, structuredClone(curNode.data));
    }
    g.preset = parsed.preset || g.preset;
    g.proportionSpec = normalizeProportionSpec(parsed.proportionSpec, parsed.headBodyRatio, parsed.customHeadBodyRatio);
    ensureGraphProportionSpec(g);
    g.nodes = parsed.nodes;
    g.edges = parsed.edges;
    for (const [lid, data] of preservedData) {
      const n = getNode(g, lid);
      if (n) n.data = data;
    }
    for (const id of [...selectedNodeIds]) {
      if (!getNode(g, id)) selectedNodeIds.delete(id);
    }
    hooks.changed();
    render();
    hooks.syncViewportMeshes?.();
  }

  function undo() {
    if (!undoStack.length) return;
    const candidate = undoStack[undoStack.length - 1];
    if (!canApplySnapshotSafely(candidate)) {
      hooks.toast('🔒 该步撤销涉及正在执行的锁定节点，请等待任务完成后再撤销');
      return;
    }
    const g = currentGraph();
    redoStack.push(snapshotState(g));
    const prev = undoStack.pop();
    applySnapshot(prev);
    syncToolbarButtons();
    hooks.toast('已撤销节点操作');
  }

  function redo() {
    if (!redoStack.length) return;
    const candidate = redoStack[redoStack.length - 1];
    if (!canApplySnapshotSafely(candidate)) {
      hooks.toast('🔒 该步重做涉及正在执行的锁定节点，请等待任务完成后再重做');
      return;
    }
    const g = currentGraph();
    undoStack.push(snapshotState(g));
    const next = redoStack.pop();
    applySnapshot(next);
    syncToolbarButtons();
    hooks.toast('已重做节点操作');
  }

  // A selected character on a 3D graph must never start an unrelated 3D build.
  function selectedLive2DTargets(g) {
    const ids = new Set();
    for (const id of selectedNodeIds) {
      const node = getNode(g, id);
      if (!node || node.type === 'source_image' || node.type === 'style_ref') continue;
      if (!isLive2DNodeType(node.type)) return [];
      const branch = connectedLive2DRigNode(g, id);
      if (branch?.layersNode) ids.add(branch.layersNode.id);
      if (branch?.rigNode) ids.add(branch.rigNode.id);
    }
    return [...ids];
  }

  function live2DToolbarMode(g) {
    if (!g.nodes.some(n => n.type === 'live2d_layers' || n.type === 'live2d_rig')) return '';
    if (selectedLive2DTargets(g).length) return 'selected';
    if (!g.nodes.some(n => n.type === 'assembly_export')) return 'live2d';
    return g.preset === 'hybrid_3d_and_25d' ? 'hybrid' : '';
  }

  function syncToolbarButtons() {
    const uBtn = $('#ngUndoBtn');
    const rBtn = $('#ngRedoBtn');
    const dBtn = $('#ngDeleteSelected');
    const reqBtn = $('#ngRequestViews');
    const al = getAgentLockState();
    if (uBtn) uBtn.disabled = undoStack.length === 0;
    if (rBtn) rBtn.disabled = redoStack.length === 0;
    if (dBtn) {
      const hasUnlockedSel = [...selectedNodeIds].some(id => !isNodeLocked(id));
      dBtn.disabled = !hasUnlockedSel;
    }
    if (reqBtn) {
      const mode = live2DToolbarMode(currentGraph());
      const live2d = mode === 'selected' || mode === 'live2d';
      const queueOnly = live2d && (!canDispatchLive2D() || live2dQueue.list().length > 0);
      reqBtn.disabled = !live2d && Boolean(hooks.session?.()?.isRequestingViews?.());
      if (queueOnly) reqBtn.textContent = mode === 'selected'
        ? tr('选中 Live2D 加入队列', 'Queue Selected Live2D')
        : tr('2.5D 加入队列', 'Queue Live2D');
      else if (mode === 'selected') reqBtn.textContent = tr('🎭 派发选中 Live2D', '🎭 Dispatch Selected Live2D');
      else if (mode === 'live2d') reqBtn.textContent = tr('🎭 派发主控 · 2.5D', '🎭 Dispatch Live2D');
      else if (mode === 'hybrid') reqBtn.textContent = tr('🎭 派发主控 · 多视图 + 2.5D', '🎭 Dispatch Views + Live2D');
      else reqBtn.textContent = tr('✨ 全自动建模', '✨ Automatic build');
    }
    syncExecBanner();
  }

  function updateSelectionVisuals() {
    for (const el of nodesLayer.querySelectorAll('.ng-node')) {
      el.classList.toggle('selected', selectedNodeIds.has(el.dataset.nodeId));
    }
    syncToolbarButtons();
  }

  function setSingleSelection(nodeId) {
    selectedNodeIds.clear();
    if (nodeId) selectedNodeIds.add(nodeId);
    updateSelectionVisuals();
  }

  function fileUrl(docRef) {
    if (!docRef?.path) return '';
    const key = docRef.path + '|' + (docRef.sha256 || '');
    if (blobUrls.has(key)) return blobUrls.get(key);
    const bytes = hooks.get().files.get(docRef.path);
    if (!bytes) return '';
    const mime = /\.png$/i.test(docRef.path) ? 'image/png' : /\.webp$/i.test(docRef.path) ? 'image/webp' : 'image/jpeg';
    const u = URL.createObjectURL(new Blob([bytes], {type: mime}));
    blobUrls.set(key, u);
    return u;
  }

  let partModelPreview = null;

  function clearBlobUrls() {
    for (const u of blobUrls.values()) URL.revokeObjectURL(u);
    blobUrls.clear();
    decodedImgCache.clear();
    partModelPreview?.clearCache?.();
  }

  partModelPreview = createPartModelPreviewController({
    hooks,
    fileUrl,
    onOpenAssemblyViewport: () => setWorkspaceMode('viewport'),
  });

  const agentBusy = () => Boolean(getAgentLockState().active || hooks.session?.()?.isRequestingViews?.());
  let agentReference;
  function attachAgentReference() {
    const form = $('#agyFollowupForm');
    if (!form || agentReference) return;
    agentReference = attachReferencePicker(form,{
      getGraph:currentGraph, fileUrl, busy:agentBusy, toast:hooks.toast,
      upload:(file,id,type) => handleImageUpload(file,id,null,type),
    });
  }
  // The session drawer is initialized immediately after the canvas.
  queueMicrotask(attachAgentReference);
  const agentFlow = attachAgentFlow({root,hooks,fileUrl,preview:partModelPreview,
    onChooseReference:() => agentReference?.open(),
    onSettings:inlineSettings({getGraph:currentGraph,busy:agentBusy,pushUndo,toast:hooks.toast,
      changed() { hooks.changed(); render(); },
      preview:({nodeId,candidate})=>partModelPreview.open(nodeId,{candidateId:candidate.id,defaultShading:'textured'}),
      generate:candidate=>hooks.generateLowPoly(candidate),
    }),
    onToggle(visible) {
      hooks.syncMasterMode?.(visible);
      closeQuickMenu();
      closeCtxMenu();
      stageEl.hidden = visible;
      if (!visible) requestAnimationFrame(renderEdges);
    },
  });

  function decodeSmallImage(docRef, maxDim = 240, {withColorBlocks = false} = {}) {
    if (!docRef?.path) return Promise.resolve(null);
    const cacheKey = `${docRef.sha256 || docRef.path}|${maxDim}`;
    let p = decodedImgCache.get(cacheKey);
    if (!p) {
      const u = fileUrl(docRef);
      if (!u) return Promise.resolve(null);
      p = new Promise(resolve => {
        const img = new Image();
        img.onload = () => {
          try {
            const nw = img.naturalWidth || maxDim;
            const nh = img.naturalHeight || maxDim;
            const sc = Math.min(1, maxDim / Math.max(nw, nh));
            const cw = Math.max(1, Math.round(nw * sc));
            const ch = Math.max(1, Math.round(nh * sc));
            const cvs = document.createElement('canvas');
            cvs.width = cw;
            cvs.height = ch;
            const ctx = cvs.getContext('2d', {willReadFrequently: true});
            ctx.drawImage(img, 0, 0, cw, ch);
            const rgba = new Uint8Array(ctx.getImageData(0, 0, cw, ch).data);
            resolve({width: cw, height: ch, rgba, blocks: null});
          } catch {
            resolve(null);
          }
        };
        img.onerror = () => resolve(null);
        img.src = u;
      });
      decodedImgCache.set(cacheKey, p);
    }
    if (!withColorBlocks) return p;
    return p.then(res => {
      if (!res) return null;
      if (!res.blocks) {
        res.blocks = analyzeMaskColorBlocks(res.rgba, res.width, res.height, {minCoveragePct: 0.16, maxRegions: 12});
      }
      return res;
    });
  }

  async function paintLiveMaskHighlightThumb(canvas, srcDoc, maskDoc, mode = 'auto', colorHex = '#ff3b30', boxSize = 96) {
    if (!canvas || !maskDoc) return;
    const [srcDec, mskDec] = await Promise.all([
      srcDoc ? decodeSmallImage(srcDoc, boxSize * 2, {withColorBlocks: false}) : Promise.resolve(null),
      decodeSmallImage(maskDoc, boxSize * 2, {withColorBlocks: mode === 'color'}),
    ]);
    if (!mskDec || !canvas.isConnected) return;
    const rivals = mode === 'color' && mskDec.blocks
      ? mskDec.blocks.map(b => b.rgb).filter(([r, g2, b]) => {
          const [tr, tg, tb] = hexToRgb(colorHex);
          return ((r - tr) ** 2 + (g2 - tg) ** 2 + (b - tb) ** 2) > 36 * 36;
        })
      : null;
    const comp = compositeMaskHighlightRgba(
      srcDec ? srcDec.rgba : null,
      srcDec ? srcDec.width : 0,
      srcDec ? srcDec.height : 0,
      mskDec.rgba,
      mskDec.width,
      mskDec.height,
      {mode, colorHex, rivalColors: rivals}
    );
    canvas.width = comp.width;
    canvas.height = comp.height;
    const ctx = canvas.getContext('2d');
    ctx.putImageData(new ImageData(comp.rgba, comp.width, comp.height), 0, 0);
  }

  function currentGraph() {
    const {project: p} = hooks.get();
    return ensureNodeGraph(p);
  }

  function applyWorldTransform() {
    const g = currentGraph();
    const vp = g.viewport ??= {panX: 24, panY: 20, zoom: 0.86};
    worldEl.style.transform = `translate(${vp.panX}px, ${vp.panY}px) scale(${vp.zoom})`;
    stageEl.style.backgroundPosition = `${vp.panX}px ${vp.panY}px`;
    const sz = Math.max(10, Math.round(24 * vp.zoom));
    stageEl.style.backgroundSize = `${sz}px ${sz}px`;
  }

  function screenToWorld(clientX, clientY, stageRect = null) {
    const rect = stageRect || stageEl.getBoundingClientRect();
    const vp = currentGraph().viewport || {panX: 0, panY: 0, zoom: 1};
    return {
      x: (clientX - rect.left - vp.panX) / vp.zoom,
      y: (clientY - rect.top - vp.panY) / vp.zoom,
    };
  }

  function portCenterInWorld(nodeId, dir, portId, stageRect = null) {
    const dot = nodesLayer.querySelector(`.ng-node[data-node-id="${nodeId}"] .ng-port.${dir}[data-port-id="${portId}"] .ng-port-dot`);
    if (!dot) return null;
    const dr = dot.getBoundingClientRect();
    return screenToWorld(dr.left + dr.width / 2, dr.top + dr.height / 2, stageRect);
  }

  function bezierPath(x1, y1, x2, y2) {
    const dx = Math.max(60, Math.abs(x2 - x1) * 0.5);
    return `M ${x1.toFixed(1)} ${y1.toFixed(1)} C ${(x1 + dx).toFixed(1)} ${y1.toFixed(1)}, ${(x2 - dx).toFixed(1)} ${y2.toFixed(1)}, ${x2.toFixed(1)} ${y2.toFixed(1)}`;
  }

  function renderEdges() {
    const g = currentGraph();
    const stageRect = stageEl.getBoundingClientRect();
    if (!stageRect || stageRect.width < 10 || stageRect.height < 10) return;

    // Batch all DOM geometry reads BEFORE mutating svgEl so large graphs never suffer O(E^2) reflow thrashing.
    const portCoordCache = new Map();
    const resolveCachedPort = (nodeId, dir, portId) => {
      const k = `${nodeId}|${dir}|${portId}`;
      if (portCoordCache.has(k)) return portCoordCache.get(k);
      const pt = portCenterInWorld(nodeId, dir, portId, stageRect);
      portCoordCache.set(k, pt);
      return pt;
    };

    const edgeSpecs = [];
    for (const e of g.edges) {
      const p1 = resolveCachedPort(e.fromNode, 'out', e.fromPort);
      const p2 = resolveCachedPort(e.toNode, 'in', e.toPort);
      if (!p1 || !p2) continue;
      edgeSpecs.push({e, p1, p2});
    }
    const wireAnchor = wireDrag ? resolveCachedPort(wireDrag.nodeId, wireDrag.dir, wireDrag.portId) : null;

    const frag = document.createDocumentFragment();
    for (const {e, p1, p2} of edgeSpecs) {
      const fromNode = getNode(g, e.fromNode);
      const toNode = getNode(g, e.toNode);
      const outSpec = NODE_SPECS[fromNode?.type]?.outputs?.find(o => o.id === e.fromPort);
      let stroke = KIND_COLORS[outSpec?.kind] || '#60a5fa';
      if (e.toPort === 'mask' && toNode?.params?.maskMode === 'color' && /^#[0-9a-fA-F]{6}$/.test(toNode?.params?.maskColor || '')) {
        stroke = toNode.params.maskColor;
      }
      const d = bezierPath(p1.x, p1.y, p2.x, p2.y);

      const grp = document.createElementNS('http://www.w3.org/2000/svg', 'g');
      const isCut = knifeDrag?.cutEdgeIds?.has(e.id);
      const edgeLocked = isEdgeLocked(e);
      grp.setAttribute('class', 'ng-edge-group' + (isCut ? ' cutting' : '') + (edgeLocked ? ' locked' : ''));
      grp.dataset.edgeId = e.id;
      const hit = document.createElementNS('http://www.w3.org/2000/svg', 'path');
      hit.setAttribute('class', 'ng-edge-hit');
      hit.setAttribute('d', d);
      hit.addEventListener('click', ev => {
        ev.stopPropagation();
        if (isEdgeLocked(e)) {
          hooks.toast('🔒 该连线正在供给执行中的锁定节点，暂时无法断开');
          return;
        }
        pushUndo();
        disconnectEdge(g, e.id);
        hooks.changed();
        render();
      });
      const path = document.createElementNS('http://www.w3.org/2000/svg', 'path');
      path.setAttribute('class', 'ng-edge-path');
      path.setAttribute('d', d);
      path.setAttribute('stroke', stroke);
      grp.append(hit, path);
      frag.append(grp);
    }

    if (wireDrag && wireAnchor) {
      const temp = document.createElementNS('http://www.w3.org/2000/svg', 'path');
      temp.setAttribute('class', 'ng-edge-temp');
      temp.setAttribute('stroke', KIND_COLORS[wireDrag.kind] || '#60a5fa');
      const d = wireDrag.dir === 'out'
        ? bezierPath(wireAnchor.x, wireAnchor.y, wireDrag.x, wireDrag.y)
        : bezierPath(wireDrag.x, wireDrag.y, wireAnchor.x, wireAnchor.y);
      temp.setAttribute('d', d);
      frag.append(temp);
    }

    if (knifeDrag && knifeDrag.pointsWorld.length >= 2) {
      const poly = document.createElementNS('http://www.w3.org/2000/svg', 'polyline');
      poly.setAttribute('class', 'ng-knife-path');
      poly.setAttribute('points', knifeDrag.pointsWorld.map(([x, y]) => `${x.toFixed(1)},${y.toFixed(1)}`).join(' '));
      frag.append(poly);
    }

    svgEl.replaceChildren(frag);
  }

  // --- Node Actions (Delete, Clone, Grab, Unlink) ---
  function deleteNodesByIds(ids) {
    const g = currentGraph();
    const valid = ids.filter(id => getNode(g, id));
    if (!valid.length) return;
    const unlocked = valid.filter(id => !isNodeLocked(id));
    const skippedLocked = valid.length - unlocked.length;
    if (!unlocked.length) {
      hooks.toast('🔒 选中的节点正在执行任务或等待拆图，已锁定保护不可删除');
      return;
    }
    const isOutputTerminal = x => x.type === 'assembly_export' || x.type === 'live2d_export';
    const totalOutputs = g.nodes.filter(isOutputTerminal).length;
    let remainingOutputs = totalOutputs;
    const deletable = unlocked.filter(id => {
      const n = getNode(g, id);
      if (n && isOutputTerminal(n)) {
        if (remainingOutputs <= 1) return false;
        remainingOutputs -= 1;
      }
      return true;
    });
    if (!deletable.length) {
      hooks.toast('至少需要保留一个导出终点节点（3D 合体导出或 2.5D 皮套导出）');
      return;
    }
    pushUndo();
    for (const id of deletable) {
      removeNode(g, hooks.get().project, id);
      selectedNodeIds.delete(id);
    }
    hooks.changed();
    render();
    hooks.syncViewportMeshes?.();
    if (skippedLocked > 0) {
      hooks.toast(`已删除 ${deletable.length} 个未锁定节点（${skippedLocked} 个执行锁定节点已自动保留）`);
    }
  }

  function cloneSelectedNodes({startGrab = false} = {}) {
    const ids = [...selectedNodeIds];
    if (!ids.length) {
      hooks.toast('请先点击或框选要克隆的节点');
      return;
    }
    const g = currentGraph();
    pushUndo();
    const created = cloneNodesInGraph(g, ids, startGrab ? 24 : 44, startGrab ? 24 : 64);
    if (!created.length) {
      hooks.toast('合体终点节点无需重复克隆');
      return;
    }
    selectedNodeIds.clear();
    for (const c of created) selectedNodeIds.add(c.id);
    hooks.changed();
    render();
    if (startGrab) {
      beginGrabMove(lastMouseClient.x, lastMouseClient.y, {alreadyPushedUndo: true});
    }
  }

  function unlinkSelectedNodes() {
    if (!selectedNodeIds.size) return;
    const g = currentGraph();
    const removable = g.edges.filter(e => (selectedNodeIds.has(e.fromNode) || selectedNodeIds.has(e.toNode)) && !isEdgeLocked(e));
    if (!removable.length) {
      if (g.edges.some(e => (selectedNodeIds.has(e.fromNode) || selectedNodeIds.has(e.toNode)) && isEdgeLocked(e))) {
        hooks.toast('🔒 关联执行中的输入连线已锁定，暂时无法断开');
      }
      return;
    }
    const rmSet = new Set(removable.map(e => e.id));
    pushUndo();
    g.edges = g.edges.filter(e => !rmSet.has(e.id));
    hooks.changed();
    render();
    hooks.toast('已断开选中节点的未锁定连线');
  }

  function beginGrabMove(clientX, clientY, {alreadyPushedUndo = false} = {}) {
    if (!selectedNodeIds.size) return;
    const g = currentGraph();
    if (!alreadyPushedUndo) pushUndo();
    const w = screenToWorld(clientX, clientY);
    const initialPositions = new Map();
    for (const id of selectedNodeIds) {
      const n = getNode(g, id);
      if (n) initialPositions.set(id, {x: n.x, y: n.y});
    }
    grabState = {startWorldX: w.x, startWorldY: w.y, initialPositions, alreadyPushedUndo};
    stageEl.classList.add('grab-mode');
    footerHintEl.textContent = '抓取移动中：移动鼠标放置节点 · 左键或 Enter 确认落位 · 右键或 Esc 取消回退';
  }

  function commitGrabMove() {
    if (!grabState) return;
    grabState = null;
    stageEl.classList.remove('grab-mode');
    footerHintEl.textContent = DEFAULT_FOOTER;
    hooks.changed();
  }

  function cancelGrabMove() {
    if (!grabState) return;
    const g = currentGraph();
    for (const [id, pos] of grabState.initialPositions) {
      const n = getNode(g, id);
      if (n) { n.x = pos.x; n.y = pos.y; }
    }
    if (!grabState.alreadyPushedUndo) undoStack.pop();
    grabState = null;
    stageEl.classList.remove('grab-mode');
    footerHintEl.textContent = DEFAULT_FOOTER;
    syncToolbarButtons();
    render();
  }

  // --- Space / Shift+A Quick-Add Search Menu & Wire Drop-to-Create ---
  function buildQuickCatalog(wireFrom = null) {
    const items = [];

    const acceptsOutKind = (branchDef, kind) => {
      if (kind === 'image' || kind === 'mask' || kind === 'style' || kind === 'ratio') {
        return branchDef.nodes.some(n =>
          n.type === 'part_views' ||
          (kind !== 'ratio' && n.type === 'part_design') ||
          (kind !== 'mask' && n.type === 'balance_views') ||
          ((kind === 'image' || kind === 'style') && n.type === 'live2d_layers')
        );
      }
      if (kind === 'views') {
        return branchDef.nodes.some(n => isMeshNodeType(n.type));
      }
      if (kind === 'layers2d') {
        return branchDef.nodes.some(n => n.type === 'live2d_rig');
      }
      if (kind === 'rig2d') {
        return branchDef.nodes.some(n => n.type === 'live2d_export');
      }
      return false;
    };

    const producesInKind = (branchDef, kind) => {
      if (kind === 'mesh') return branchDef.nodes.some(n => n.type === 'tripo_mesh');
      if (kind === 'views') return branchDef.nodes.some(n => n.type === 'part_views');
      if (kind === 'image') return branchDef.nodes.some(n => n.type === 'part_design');
      if (kind === 'guide') return branchDef.nodes.some(n => n.type === 'balance_views');
      if (kind === 'layers2d') return branchDef.nodes.some(n => n.type === 'live2d_layers');
      if (kind === 'rig2d') return branchDef.nodes.some(n => n.type === 'live2d_rig');
      return false;
    };

    const branchMatchesWire = (br) => {
      if (!wireFrom) return true;
      return wireFrom.dir === 'out' ? acceptsOutKind(br, wireFrom.kind) : producesInKind(br, wireFrom.kind);
    };

    // 0. Enabled Community Mods: Custom Specialized Nodes & Branches!
    const enabledMods = (globalThis.__morphogemLoadedMods || []).filter(m => m.enabled);
    for (const mod of enabledMods) {
      for (const cn of mod.customNodes || []) {
        const spec = NODE_SPECS[cn.baseType];
        if (!spec) continue;
        if (wireFrom) {
          if (wireFrom.dir === 'out' && !spec.inputs.some(i => i.kind === wireFrom.kind)) continue;
          if (wireFrom.dir === 'in' && !spec.outputs.some(o => o.kind === wireFrom.kind)) continue;
        }
        items.push({
          category: `🧩 Mod 扩展 · ${mod.name}`,
          title: `🧩 ${cn.title}`,
          desc: cn.description || `来自 Mod「${mod.name}」的专属节点`,
          keywords: `${cn.title} ${cn.description || ''} ${mod.name} ${(mod.tags || []).join(' ')} mod`,
          tag: cn.badge || 'Mod 节点',
          tagClass: 'custom',
          action: (wx, wy) => {
            const g = currentGraph();
            pushUndo();
            const n = createNode(cn.baseType, wx, wy, cn.params || {});
            n.params = {...n.params, ...structuredClone(cn.params || {})};
            g.nodes.push(n);
            if (!wireFrom) {
              if (cn.baseType === 'part_views' || cn.baseType === 'balance_views') {
                const src = g.nodes.find(x => x.type === 'source_image');
                if (src) try { connectPorts(g, src.id, 'image', n.id, 'source'); } catch {}
              } else if (cn.baseType === 'tripo_mesh') {
                const asm = g.nodes.find(x => x.type === 'assembly_export');
                if (asm) try { connectPorts(g, n.id, 'mesh', asm.id, 'meshes'); } catch {}
              }
            } else {
              applyPendingWireToCreated([n], wireFrom);
            }
            setSingleSelection(n.id);
            hooks.changed();
            render();
          },
        });
      }
      for (const br of mod.branches || []) {
        if (!branchMatchesWire(br)) continue;
        items.push({
          category: `🧩 Mod 扩展 · ${mod.name}`,
          title: `🧩 ${br.name}`,
          desc: br.description || `来自 Mod「${mod.name}」的专属组合分支`,
          keywords: `${br.name} ${br.description || ''} ${mod.name} ${(mod.tags || []).join(' ')} mod branch`,
          tag: 'Mod 分支',
          tagClass: 'custom',
          action: (wx, wy) => spawnBranchItem(br, wx, wy, wireFrom),
        });
      }
    }

    // 1. User-Saved Custom Branches (Top Priority!)
    for (const br of userPresets.branches) {
      if (!branchMatchesWire(br)) continue;
      items.push({
        category: '🌟 我的自定义分支',
        title: `🌿 ${br.name}`,
        desc: br.description || `包含 ${br.nodes?.length || 1} 个节点的自定义分支`,
        keywords: `${br.name} ${br.description || ''} custom branch 自定义分支`,
        tag: '我的分支',
        tagClass: 'custom',
        action: (wx, wy) => spawnBranchItem(br, wx, wy, wireFrom),
      });
    }

    // 2. Builtin Curated Branches (BlenderMCP Scored Branch FIRST!)
    const orderedBranches = [
      ...BUILTIN_BRANCH_PRESETS.filter(b => b.id === 'builtin_blender_mcp_scored_branch'),
      ...BUILTIN_BRANCH_PRESETS.filter(b => b.id !== 'builtin_blender_mcp_scored_branch'),
    ];
    for (const br of orderedBranches) {
      if (!branchMatchesWire(br)) continue;
      const isBmc = br.id === 'builtin_blender_mcp_scored_branch';
      items.push({
        category: isBmc ? '🧊 BlenderMCP 推荐闭环分支（主线）' : '⚡ 快捷组合分支（自动连线）',
        title: `${isBmc ? '🧊' : '⚡'} ${br.name}`,
        desc: br.description,
        keywords: br.id === 'live2d_pipeline'
          ? `${br.id} ${br.name} ${br.description} live2d 2.5d psd vtuber 皮套 拆层 绑骨`
          : `${br.id} ${br.name} ${br.description} blender mcp score clay coloring material face hair body weapon wing 裸脸 头发 身体 武器 打分 建模`,
        tag: isBmc ? '主线推荐' : '预设分支',
        tagClass: 'branch',
        action: (wx, wy) => spawnBranchItem(br, wx, wy, wireFrom),
      });
    }

    // 3. Individual Atomic Nodes (Unified hybrid flow first)
    const nodeEntries = [
      ['proportion_guide', tr('🧍 人体比例参考（可选）', '🧍 Human Proportion Guide (Optional)'), tr('可视化头身比/肩腰胯比例节点：人形角色启用约束视图，非人形道具/建筑自动跳过', 'Parametric body proportion node for humanoid views; auto-skipped for non-humanoid props/buildings'), 'proportion human ratio mannequin body 头身比 体型 人体 比例'],
      ['agent_settings',tr('⚙ 综合建模配置','⚙ Unified Model Settings'),tr('拆件数、柔体 Tripo 质量、硬表面上色通道、高模面数、四边面拓扑与低模配置','Part count, Tripo soft-body quality, hard-surface coloring channel, faces, quad topology and low-poly'),'agent configuration faces topology quad tripo 四边面 配置 拓扑 面数 低模 高模 上色'],
      ['auto_split', '🧩 AI 自动拆件规划 (BOM)', '分析主立绘并自动拆出独立部件清单，一键派生下游拆件→确认→六视图→BlenderMCP建模打分链', 'auto split bom parts 自动拆件 规划 拆解清单'],
      ['part_design', '✨ 拆分件与设计细化（含确认门控）', '独立拆出单个部件并支持多轮设计细化（v1/v2…），手动确认定稿后再解锁下游多视图', 'part design split refine confirm hard surface 拆分件 细化 确认 迭代 硬表面 武器 护甲 部件'],
      ['part_views', '✂️ 部件正交六/四视图拆图', '锁定上游细化母版生成正/左/右/背/顶/底正交蓝图（支持 Mask 遮罩边界）', 'part views split mask 拆图 部件 六视图 四视图 遮罩'],
      ['blender_model', '🧊 BlenderMCP 四阶建模节点', '按「1.白模 → 2.白模拼接 → 3.分件上色 → 4.材质」四阶段执行 BMesh/SubD/Z-Buffer 投射/双尺度 AO 建模', 'blender mcp model clay assembly coloring material bmesh subd 四阶 三阶 建模 白模 拼接 分件上色 材质'],
      ['model_scorer', '🎯 三维质量打分与阈值闭环', '配置目标分数阈值（如 88%），执行白模 V2 红橙双框检测与 5D 材质评估，未达标自动闭环迭代直至达标', 'model scorer target score threshold audit 闭环 打分 阈值 评分 诊断看板'],
      ['clay_assembly', '🧩 白模预拼接对位（保持分件上色）', '在白模达标后、分件上色前汇总各部件白模对齐空间比例与防穿模；确认后保持独立分件网格进入分件上色', 'clay assembly fit stitch pre-assembly 白模 拼接 拼装 对位 预拼 防穿模 分件上色'],
      ['model_preview', '🗿 单件视图与白模预览（组装前预检）', '轻量级零常驻 WebGL 单件预览节点：无需先接入合体，即可展开 2D 参考视图与 3D 白模/原材质/线框同屏对照', 'model preview clay white model inspect 预览 白模 单件 视图 对照 3d'],
      ['mask_ref', '🎭 Mask 分区遮罩图', '上传黑白遮罩、半透明涂鸦或多色 ID Mask，连入拆件/拆图节点精准指定边界', 'mask id segmentation 遮罩 蒙版 抠图 分区'],
      ['style_ref', '🎨 画风参考立绘', '提供赛璐璐/厚涂/写实渲染画风与材质色调参考', 'style ref 画风 上色 参考'],
      ['balance_views', '📐 全身合体比例三视图', '生成正/侧/背全身比例标尺，配合参数化头身比校准 3D 合体', 'balance guide three views 三视图 比例尺 头身比'],
      ['source_image', '🖼️ 主立绘（目标原画）', '输入核心角色或物件的目标原画立绘', 'source main image 主立绘 原画 输入'],
      ['assembly_export', '🧩 3D 合体对位与最终导出', '汇聚多部件 3D 网格并在 Blender 中合并导出 FBX / GLB / Blend', 'assembly export merge 合体 导出 终点'],
      ['live2d_layers', '🎭 2.5D 像素锁定分层', '将主立绘拆解为像素锁定 Live2D 分层、表情差分、9 视角转头与可选法线/深度打光', 'live2d 2.5d layers slice vtuber psd 拆层 分层 皮套 表情'],
      ['live2d_rig', '🦴 2.5D 绑骨与光流转头', '配置物理模拟、口型同步与自动眨眼，执行 Rig 质量审计并在 2.5D 视口实时预览', 'live2d 2.5d rig morph physics blink audit 绑骨 物理 审计 转头'],
      ['live2d_export', '📦 Cubism PSD 与皮套导出', '打包导出 Live2D Cubism 标准分层 PSD 与完整可动皮套资产包 (.zip)', 'live2d cubism psd export bundle 导出 皮套 打包'],
      ['tripo_mesh', '📦 Tripo 3D 建模（可选旧版通道）', '可选 Tripo 云端通道：接收四方向视图生成 HD 或 Smart 网格', 'tripo mesh 3d model 建模 网格 高模 低模 smart 可选 旧版'],
      ['tripo_retexture', '📦 Tripo UV 重展开与上色（可选旧版）', '可选 Tripo 云端通道：对上游 3D 网格重展 Smart UV 与贴图上色', 'uv unwrap smart uv retexture texture 重展开 上色 贴图 可选 旧版'],
    ];

    for (const [type, title, desc, kw] of nodeEntries) {
      const spec = NODE_SPECS[type];
      if (wireFrom) {
        if (wireFrom.dir === 'out' && !spec.inputs.some(i => i.kind === wireFrom.kind)) continue;
        if (wireFrom.dir === 'in' && !spec.outputs.some(o => o.kind === wireFrom.kind)) continue;
      }
      const isOptionalTripo = type === 'tripo_mesh' || type === 'tripo_retexture';
      items.push({
        category: isOptionalTripo ? '📦 可选旧版 Tripo 通道' : isLive2DNodeType(type) ? '🎭 2.5D Live2D 节点' : '🧩 独立基础节点',
        title,
        desc,
        keywords: `${title} ${desc} ${kw} ${type}`,
        tag: spec.badge,
        tagClass: isLive2DNodeType(type) ? 'custom' : '',
        action: (wx, wy) => {
          if (type === 'agent_settings') return openModelSettings(wx,wy);
          const g = currentGraph();
          pushUndo();
          const n = createNode(
            type,
            wx,
            wy,
            type === 'part_design'
              ? {partName: '新拆分部件', requireConfirm: true}
              : type === 'part_views'
                ? {partName: '自定义部件', viewCount: 6}
                : {}
          );
          g.nodes.push(n);
          if (!wireFrom) {
            if (type === 'auto_split' || type === 'live2d_layers') {
              const src = g.nodes.find(x => x.type === 'source_image');
              const sty = g.nodes.find(x => x.type === 'style_ref');
              if (src) try { connectPorts(g, src.id, 'image', n.id, 'source'); } catch {}
              if (sty) try { connectPorts(g, sty.id, 'style', n.id, 'style'); } catch {}
            } else if (type === 'part_design' || type === 'part_views' || type === 'balance_views') {
              const autoSp = type === 'part_design' ? g.nodes.find(x => x.type === 'auto_split') : null;
              const src = g.nodes.find(x => x.type === 'source_image');
              if (autoSp) try { connectPorts(g, autoSp.id, 'parts', n.id, 'source'); } catch {}
              else if (src) try { connectPorts(g, src.id, 'image', n.id, 'source'); } catch {}
              if (type === 'part_design') {
                const sty = g.nodes.find(x => x.type === 'style_ref');
                if (sty) try { connectPorts(g, sty.id, 'style', n.id, 'style'); } catch {}
              }
            } else if (type === 'live2d_rig') {
              const upL = g.nodes.find(x => x.type === 'live2d_layers' && !outgoingEdges(g, x.id, 'layers2d').length)
                || g.nodes.find(x => x.type === 'live2d_layers');
              const dnE = g.nodes.find(x => x.type === 'live2d_export' && !incomingEdges(g, x.id, 'rig2d').length);
              if (upL) try { connectPorts(g, upL.id, 'layers2d', n.id, 'layers2d'); } catch {}
              if (dnE) try { connectPorts(g, n.id, 'rig2d', dnE.id, 'rig2d'); } catch {}
            } else if (type === 'live2d_export') {
              const upR = g.nodes.find(x => x.type === 'live2d_rig' && !outgoingEdges(g, x.id, 'rig2d').length)
                || g.nodes.find(x => x.type === 'live2d_rig');
              if (upR) try { connectPorts(g, upR.id, 'rig2d', n.id, 'rig2d'); } catch {}
            } else if (isMeshNodeType(type) && type !== 'model_preview') {
              const asm = g.nodes.find(x => x.type === 'assembly_export');
              if (asm) try { connectPorts(g, n.id, 'mesh', asm.id, 'meshes'); } catch {}
            }
          } else {
            applyPendingWireToCreated([n], wireFrom);
            if (type === 'live2d_layers' && !incomingEdges(g, n.id, 'style').length) {
              const sty = g.nodes.find(x => x.type === 'style_ref');
              if (sty) try { connectPorts(g, sty.id, 'style', n.id, 'style'); } catch {}
            }
            if ((['part_design', 'part_views', 'balance_views'].includes(type) && wireFrom.dir === 'out' && wireFrom.kind !== 'image') ||
                (type === 'part_design' && wireFrom.dir === 'in' && wireFrom.kind === 'image') ||
                (type === 'live2d_layers' && !incomingEdges(g, n.id, 'source').length)) {
              const src = g.nodes.find(x => x.type === 'source_image');
              if (src) try { connectPorts(g, src.id, 'image', n.id, 'source'); } catch {}
            }
            // Splice model_scorer, tripo_retexture, model_preview, or clay_assembly cleanly between upstream mesh node and assembly_export
            if ((type === 'model_scorer' || type === 'tripo_retexture' || type === 'model_preview' || type === 'clay_assembly') && wireFrom.dir === 'out' && wireFrom.kind === 'mesh') {
              const asmEdge = g.edges.find(
                e => e.fromNode === wireFrom.nodeId && e.fromPort === 'mesh' && getNode(g, e.toNode)?.type === 'assembly_export'
              );
              if (asmEdge) {
                const asmId = asmEdge.toNode;
                disconnectEdge(g, asmEdge.id);
                try { connectPorts(g, n.id, 'mesh', asmId, 'meshes'); } catch {}
              }
              if (type === 'model_scorer' || type === 'model_preview') {
                const upPv = resolveUpstreamViewsNode(g, wireFrom.nodeId);
                if (upPv) try { connectPorts(g, upPv.id, 'views', n.id, 'views'); } catch {}
              }
            }
          }
          setSingleSelection(n.id);
          hooks.changed();
          render();
          if (type === 'part_design' || type === 'part_views') {
            const inp = nodesLayer.querySelector(`.ng-node[data-node-id="${n.id}"] .part-name-input`);
            if (inp) { inp.focus(); inp.select(); }
          }
        },
      });
    }

    return items;
  }

  function applyPendingWireToCreated(createdNodes, wireFrom) {
    if (!wireFrom || !createdNodes.length) return;
    const g = currentGraph();
    if (wireFrom.dir === 'out') {
      for (const n of createdNodes) {
        const matchIn = NODE_SPECS[n.type]?.inputs?.find(i => i.kind === wireFrom.kind);
        if (matchIn) {
          try { connectPorts(g, wireFrom.nodeId, wireFrom.portId, n.id, matchIn.id); } catch {}
          break;
        }
      }
    } else if (wireFrom.dir === 'in') {
      for (let i = createdNodes.length - 1; i >= 0; i--) {
        const n = createdNodes[i];
        const matchOut = NODE_SPECS[n.type]?.outputs?.find(o => o.kind === wireFrom.kind);
        if (matchOut) {
          try { connectPorts(g, n.id, matchOut.id, wireFrom.nodeId, wireFrom.portId); } catch {}
          break;
        }
      }
    }
  }

  function spawnBranchItem(branchDef, wx, wy, wireFrom) {
    const g = currentGraph();
    pushUndo();
    const created = insertBranchPreset(g, branchDef, {x: wx, y: wy, autoWire: true});
    applyPendingWireToCreated(created, wireFrom);
    selectedNodeIds.clear();
    for (const c of created) selectedNodeIds.add(c.id);
    hooks.changed();
    render();
  }

  function openQuickMenu(clientX, clientY, {wireFrom = null, spawnAtStageCenter = false} = {}) {
    closeCtxMenu();
    const sr = stageEl.getBoundingClientRect();
    const clampedX = Math.max(sr.left + 40, Math.min(sr.right - 40, clientX));
    const clampedY = Math.max(sr.top + 40, Math.min(sr.bottom - 40, clientY));
    const spawnScreenX = spawnAtStageCenter ? (sr.left + sr.width * 0.45) : clampedX;
    const spawnScreenY = spawnAtStageCenter ? (sr.top + sr.height * 0.42) : clampedY;
    const w = screenToWorld(spawnScreenX, spawnScreenY);
    quickMenuContext = {worldX: Math.round(w.x - 40), worldY: Math.round(w.y - 20), wireFrom};

    if (wireFrom) {
      quickFilterTagEl.hidden = false;
      quickFilterTagEl.textContent = wireFrom.dir === 'out'
        ? `🔗 自动连接「${KIND_LABELS[wireFrom.kind] || wireFrom.kind}」输出到新节点：`
        : `🔗 自动创建上游节点接入「${KIND_LABELS[wireFrom.kind] || wireFrom.kind}」：`;
    } else {
      quickFilterTagEl.hidden = true;
    }

    quickMenuEl.hidden = false;
    const menuW = 360;
    const menuH = 420;
    const left = Math.max(12, Math.min(window.innerWidth - menuW - 12, clientX));
    const top = Math.max(52, Math.min(window.innerHeight - menuH - 12, clientY));
    quickMenuEl.style.left = `${left}px`;
    quickMenuEl.style.top = `${top}px`;

    quickSearchEl.value = '';
    quickActiveIdx = 0;
    renderQuickMenuList();
    requestAnimationFrame(() => quickSearchEl.focus());
  }

  function closeQuickMenu() {
    quickMenuEl.hidden = true;
    quickMenuContext = null;
  }

  function renderQuickMenuList() {
    if (!quickMenuContext) return;
    const q = quickSearchEl.value.trim().toLowerCase();
    const all = buildQuickCatalog(quickMenuContext.wireFrom);
    quickFilteredItems = q
      ? all.filter(it => it.keywords.toLowerCase().includes(q) || it.title.toLowerCase().includes(q))
      : all;
    if (quickActiveIdx >= quickFilteredItems.length) quickActiveIdx = 0;

    quickListEl.replaceChildren();
    if (!quickFilteredItems.length) {
      const empty = document.createElement('div');
      empty.style.cssText = 'padding:16px;text-align:center;color:#64748b;font-size:12px';
      empty.textContent = '没有匹配的节点或分支预设';
      quickListEl.append(empty);
      return;
    }

    let lastCat = '';
    quickFilteredItems.forEach((item, idx) => {
      if (item.category !== lastCat) {
        lastCat = item.category;
        const cat = document.createElement('div');
        cat.className = 'ng-quick-cat';
        cat.textContent = lastCat;
        quickListEl.append(cat);
      }
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'ng-quick-item' + (idx === quickActiveIdx ? ' active' : '');
      btn.innerHTML = `
        <div class="ng-quick-item-main">
          <span class="ng-quick-item-title"></span>
          <span class="ng-quick-item-desc"></span>
        </div>
        <span class="ng-quick-tag ${item.tagClass || ''}"></span>
      `;
      btn.querySelector('.ng-quick-item-title').textContent = item.title;
      btn.querySelector('.ng-quick-item-desc').textContent = item.desc;
      btn.querySelector('.ng-quick-tag').textContent = item.tag;
      btn.onmouseenter = () => {
        quickActiveIdx = idx;
        for (const [i, el] of [...quickListEl.querySelectorAll('.ng-quick-item')].entries()) {
          el.classList.toggle('active', i === idx);
        }
      };
      btn.onclick = () => {
        const ctx = quickMenuContext;
        closeQuickMenu();
        if (ctx) item.action(ctx.worldX, ctx.worldY);
      };
      quickListEl.append(btn);
    });
  }

  quickSearchEl.addEventListener('input', () => {
    quickActiveIdx = 0;
    renderQuickMenuList();
  });

  quickSearchEl.addEventListener('keydown', ev => {
    if (ev.key === 'ArrowDown') {
      ev.preventDefault();
      if (quickFilteredItems.length) {
        quickActiveIdx = (quickActiveIdx + 1) % quickFilteredItems.length;
        renderQuickMenuList();
        quickListEl.querySelector('.ng-quick-item.active')?.scrollIntoView({block: 'nearest'});
      }
    } else if (ev.key === 'ArrowUp') {
      ev.preventDefault();
      if (quickFilteredItems.length) {
        quickActiveIdx = (quickActiveIdx - 1 + quickFilteredItems.length) % quickFilteredItems.length;
        renderQuickMenuList();
        quickListEl.querySelector('.ng-quick-item.active')?.scrollIntoView({block: 'nearest'});
      }
    } else if (ev.key === 'Enter') {
      ev.preventDefault();
      const chosen = quickFilteredItems[quickActiveIdx];
      const ctx = quickMenuContext;
      if (chosen && ctx) {
        closeQuickMenu();
        chosen.action(ctx.worldX, ctx.worldY);
      }
    } else if (ev.key === 'Escape') {
      ev.preventDefault();
      closeQuickMenu();
    }
  });

  // --- Right-Click Context Menu (Single Node, Box-Selected Group, or Empty Canvas) ---
  function openCtxMenu(clientX, clientY, nodeId = null) {
    closeQuickMenu();
    ctxOpenClient = {x: clientX, y: clientY};
    if (nodeId && !selectedNodeIds.has(nodeId)) {
      setSingleSelection(nodeId);
    }
    const g = currentGraph();
    const selList = [...selectedNodeIds].filter(id => Boolean(getNode(g, id)));
    const hasSel = selList.length > 0;
    const selNodes = selList.map(id => getNode(g, id)).filter(Boolean);
    const hasLocked = selList.some(id => isNodeLocked(id));
    const hasViewNode = selNodes.some(n => n.type === 'part_design' || n.type === 'part_views' || n.type === 'balance_views');
    const aiTargetIds = selNodes.filter(isAiPipelineNode).map(n => n.id);
    const unconfirmedDesigns = selNodes.filter(n =>
      (n.type === 'part_design' && n.data?.image?.path && !n.data?.confirmed) ||
      (n.type === 'balance_views' && n.params?.requireConfirm && !n.data?.confirmed && getViewKeysForNode(n).every(k => n.data?.views?.[k]?.sha256))
    );
    const clayAsmConfirmTargets = selNodes.filter(
      n => n.type === 'clay_assembly' || (n.type === 'blender_model' && (n.params?.stage === 'clay_assembly' || (n.data?.completedStages?.clay && !n.data?.completedStages?.clay_assembly)))
    );

    const headerEl = ctxMenuEl.querySelector('#ngCtxHeader');
    if (headerEl) {
      if (selNodes.length > 1) {
        headerEl.textContent = tr(`已框选 ${selNodes.length} 个节点`, `${selNodes.length} Nodes Selected`);
      } else if (selNodes.length === 1) {
        const n = selNodes[0];
        const title = n.params?.partName || n.params?.title || NODE_SPECS[n.type]?.defaultTitle || n.id;
        headerEl.textContent = title;
      } else {
        headerEl.textContent = tr('节点画布操作', 'Node Graph Canvas');
      }
    }

    const addBtn = ctxMenuEl.querySelector('#ngCtxAddNodeBtn');
    const previewModelBtn = ctxMenuEl.querySelector('#ngCtxPreviewModelBtn');
    const exportModelBtn = ctxMenuEl.querySelector('#ngCtxExportModelBtn');
    const aiReqBtn = ctxMenuEl.querySelector('#ngCtxAiReqBtn');
    const confirmBtn = ctxMenuEl.querySelector('#ngCtxConfirmDesignsBtn');
    const confirmClayAsmBtn = ctxMenuEl.querySelector('#ngCtxConfirmClayAsmBtn');
    const unlockBtn = ctxMenuEl.querySelector('#ngCtxUnlockBtn');
    const expBtn = ctxMenuEl.querySelector('#ngCtxExportViewsBtn');
    const saveBranchBtn = ctxMenuEl.querySelector('#ngCtxSaveBranchBtn');
    const saveTplBtn = ctxMenuEl.querySelector('#ngCtxSaveTemplateBtn');
    const cloneBtn = ctxMenuEl.querySelector('#ngCtxCloneBtn');
    const grabBtn = ctxMenuEl.querySelector('#ngCtxGrabBtn');
    const collapseBtn = ctxMenuEl.querySelector('#ngCtxCollapseBtn');
    const autoLayoutBtn = ctxMenuEl.querySelector('#ngCtxAutoLayoutBtn');
    const focusBtn = ctxMenuEl.querySelector('#ngCtxFocusBtn');
    const selectAllBtn = ctxMenuEl.querySelector('#ngCtxSelectAllBtn');
    const unlinkBtn = ctxMenuEl.querySelector('#ngCtxUnlinkBtn');
    const deleteBtn = ctxMenuEl.querySelector('#ngCtxDeleteBtn');
    const aiSep = ctxMenuEl.querySelector('#ngCtxAiSep');
    const dangerSep = ctxMenuEl.querySelector('#ngCtxDangerSep');

    const previewTargetNode = selNodes.find(n => isMeshNodeType(n.type)) || null;
    const exportTargetNode = selNodes.find(n => {
      if (!isMeshNodeType(n.type) && n.type !== 'model_scorer') return false;
      const m = n.data?.candidates?.length ? n : resolveUpstreamMeshNode(g, n.id);
      return Boolean(m?.data?.candidates?.length);
    }) || null;

    if (addBtn) {
      addBtn.querySelector('span').textContent = tr('➕ 添加节点 / 分支…', '➕ Add Node / Branch...');
    }
    if (previewModelBtn) {
      previewModelBtn.hidden = !previewTargetNode;
      previewModelBtn.querySelector('span').textContent = tr('🗿 展开预览：视图 + 3D 白模', '🗿 Preview Views + 3D Clay');
    }
    if (exportModelBtn) {
      exportModelBtn.hidden = !exportTargetNode || !hooks.exportNodeCandidate;
      exportModelBtn.querySelector('span').textContent = tr('⬇ 导出此节点 3D 模型 (FBX + GLB)', '⬇ Export Node 3D Model (FBX + GLB)');
    }
    if (aiReqBtn) {
      aiReqBtn.hidden = aiTargetIds.length === 0;
      aiReqBtn.querySelector('span').textContent = aiTargetIds.length > 1
        ? tr(`🧠 交由 AI 主控派发选中的 ${aiTargetIds.length} 个节点`, `🧠 Dispatch ${aiTargetIds.length} Selected via Master AI`)
        : tr('🧠 交由 AI 主控派发此节点', '🧠 Dispatch Node via Master AI');
    }
    if (confirmBtn) {
      confirmBtn.hidden = unconfirmedDesigns.length === 0;
      confirmBtn.querySelector('span').textContent = unconfirmedDesigns.length > 1
        ? tr(`✓ 批量确认 ${unconfirmedDesigns.length} 个拆件定稿`, `✓ Confirm ${unconfirmedDesigns.length} Split Designs`)
        : tr('✓ 确认此拆分件定稿', '✓ Confirm Split Design');
    }
    if (confirmClayAsmBtn) {
      confirmClayAsmBtn.hidden = clayAsmConfirmTargets.length === 0;
      confirmClayAsmBtn.querySelector('span').textContent = tr('✓ 确认白模拼接 · 进入分件上色', '✓ Confirm Clay Fit → Per-Part Color');
    }
    if (unlockBtn) {
      unlockBtn.hidden = !hasLocked;
      unlockBtn.querySelector('span').textContent = selList.length > 1
        ? tr('🔓 解锁选中的锁定节点', '🔓 Unlock Selected Nodes')
        : tr('🔓 解锁此节点', '🔓 Unlock This Node');
    }
    if (expBtn) {
      expBtn.hidden = !hasViewNode;
      expBtn.querySelector('span').textContent = selList.length > 1
        ? tr('📤 打包导出选中节点视图 (.zip)', '📤 Export Selected Views (.zip)')
        : tr('📤 导出此节点视图 (.zip)', '📤 Export Node Views (.zip)');
    }
    if (aiSep) {
      aiSep.hidden = !(previewTargetNode || exportTargetNode || aiTargetIds.length > 0 || unconfirmedDesigns.length > 0 || clayAsmConfirmTargets.length > 0 || hasLocked || hasViewNode);
    }
    if (saveBranchBtn) {
      saveBranchBtn.hidden = !hasSel;
      saveBranchBtn.querySelector('span').textContent = selList.length > 1
        ? tr(`🌿 将框选的 ${selList.length} 个节点存为「分支预设」…`, `🌿 Save ${selList.length} Selected as Branch...`)
        : tr('🌿 将此节点存为「分支预设」…', '🌿 Save Node as Branch Preset...');
    }
    if (saveTplBtn) {
      saveTplBtn.hidden = false;
      saveTplBtn.querySelector('span').textContent = selList.length >= 2
        ? tr(`💾 将框选的 ${selList.length} 个节点存为「模板」…`, `💾 Save ${selList.length} Selected as Template...`)
        : tr('💾 将当前画布存为「模板」…', '💾 Save Canvas as Template...');
    }
    if (cloneBtn) cloneBtn.hidden = !hasSel;
    if (grabBtn) grabBtn.hidden = !hasSel;
    if (collapseBtn) {
      collapseBtn.hidden = !hasSel;
      const anyExpanded = selNodes.some(n => !n.params?.collapsed);
      collapseBtn.querySelector('span').textContent = anyExpanded
        ? tr('👁️ 折叠选中节点参数（仅看图）', '👁️ Collapse Selected Nodes')
        : tr('📝 展开选中节点参数', '📝 Expand Selected Nodes');
    }
    if (autoLayoutBtn) autoLayoutBtn.hidden = false;
    if (unlinkBtn) unlinkBtn.hidden = !hasSel;
    if (focusBtn) {
      focusBtn.querySelector('span').textContent = hasSel
        ? tr('🎯 聚焦选中节点', '🎯 Focus Selected')
        : tr('🎯 适应全图视图', '🎯 Fit All Nodes');
    }
    if (selectAllBtn) {
      selectAllBtn.hidden = hasSel && selList.length === g.nodes.length;
    }
    if (deleteBtn) deleteBtn.hidden = !hasSel;
    if (dangerSep) dangerSep.hidden = !hasSel;

    ctxMenuEl.hidden = false;
    const menuW = Math.max(248, ctxMenuEl.offsetWidth || 248);
    const menuH = Math.min(window.innerHeight - 60, ctxMenuEl.offsetHeight || 320);
    const left = Math.max(10, Math.min(window.innerWidth - menuW - 10, clientX));
    const top = Math.max(42, Math.min(window.innerHeight - menuH - 10, clientY));
    ctxMenuEl.style.left = `${left}px`;
    ctxMenuEl.style.top = `${top}px`;
  }

  function closeCtxMenu() {
    ctxMenuEl.hidden = true;
  }

  ctxMenuEl.onclick = ev => {
    const btn = ev.target.closest('[data-ctx]');
    if (!btn) return;
    const act = btn.dataset.ctx;
    const pos = {...ctxOpenClient};
    closeCtxMenu();
    if (act === 'add-node') {
      openQuickMenu(pos.x, pos.y);
    } else if (act === 'preview-part-model') {
      const g = currentGraph();
      const target = [...selectedNodeIds].map(id => getNode(g, id)).find(n => n && isMeshNodeType(n.type));
      if (target) partModelPreview?.open(target.id);
    } else if (act === 'export-part-model') {
      const g = currentGraph();
      const target = [...selectedNodeIds].map(id => getNode(g, id)).find(n => {
        if (!n || (!isMeshNodeType(n.type) && n.type !== 'model_scorer')) return false;
        const m = n.data?.candidates?.length ? n : resolveUpstreamMeshNode(g, n.id);
        return Boolean(m?.data?.candidates?.length);
      });
      if (target) void hooks.exportNodeCandidate?.({nodeId: target.id, formats: ['fbx', 'glb']});
    } else if (act === 'ai-request') {
      const g = currentGraph();
      const targets = [...selectedNodeIds].map(id => getNode(g, id)).filter(n => n && isAiPipelineNode(n));
      if (targets.length) {
        const ids = targets.map(n => n.id);
        if (targets.every(n => isLive2DNodeType(n.type))) void requestLive2D(ids);
        else void hooks.requestGraphViews(ids);
      }
    } else if (act === 'confirm-clay-assembly') {
      const g = currentGraph();
      pushUndo();
      const res = confirmClayAssemblyAndAdvanceToColoring(g, [...selectedNodeIds], {allowWithoutMesh: true});
      hooks.changed();
      render();
      hooks.toast(tr(
        `✓ 已确认白模拼接！${res.advancedCount} 个部件保持独立分件，已进入「3.分件上色」阶段！`,
        `✓ Clay assembly confirmed! ${res.advancedCount} separate parts advanced to Stage 3 Per-Part Coloring!`
      ));
    } else if (act === 'confirm-designs') {
      const g = currentGraph();
      let cnt = 0;
      pushUndo();
      for (const id of selectedNodeIds) {
        const n = getNode(g, id);
        if (n?.type === 'part_design' && n.data?.image?.path && !n.data?.confirmed) {
          n.data.confirmed = true;
          n.data.confirmedRevisionId = n.data.selectedRevisionId || '';
          cnt++;
        } else if (n?.type === 'balance_views' && n.params?.requireConfirm && !n.data?.confirmed && getViewKeysForNode(n).every(k => n.data?.views?.[k]?.sha256)) {
          n.data.confirmed = true;
          cnt++;
        }
      }
      if (cnt > 0) {
        hooks.changed();
        render();
        hooks.toast(tr(`✓ 已批量确认 ${cnt} 个拆分件定稿，下游多视图已解锁！`, `✓ Confirmed ${cnt} split part designs!`));
      }
    } else if (act === 'unlock') {
      void unlockSpecificNodes([...selectedNodeIds]);
    } else if (act === 'export-views') {
      exportViewNodesZip([...selectedNodeIds]);
    } else if (act === 'save-branch') {
      openSavePresetDialog('branch');
    } else if (act === 'save-template') {
      openSavePresetDialog('template', {preferSelected: selectedNodeIds.size >= 2});
    } else if (act === 'clone') {
      cloneSelectedNodes({startGrab: true});
    } else if (act === 'grab') {
      beginGrabMove(pos.x, pos.y);
    } else if (act === 'toggle-collapse') {
      const g = currentGraph();
      const targets = [...selectedNodeIds].map(id => getNode(g, id)).filter(Boolean);
      if (targets.length) {
        const shouldCollapse = targets.some(n => !n.params?.collapsed);
        for (const n of targets) n.params.collapsed = shouldCollapse;
        hooks.changed();
        render();
        requestAnimationFrame(() => resolveCanvasOverlaps({fit: false}));
      }
    } else if (act === 'auto-layout') {
      autoLayoutCanvas({fit: true});
    } else if (act === 'focus') {
      fitCanvas(selectedNodeIds.size > 0);
    } else if (act === 'select-all') {
      const g = currentGraph();
      for (const n of g.nodes) selectedNodeIds.add(n.id);
      updateSelectionVisuals();
    } else if (act === 'unlink') {
      unlinkSelectedNodes();
    } else if (act === 'delete') {
      deleteNodesByIds([...selectedNodeIds]);
    }
  };

  // --- Save Template / Save Branch / Preset Manager Dialogs ---
  function openSavePresetDialog(mode = 'template', {preferSelected = false} = {}) {
    saveModalMode = mode;
    const g = currentGraph();
    const titleEl = savePresetDlg.querySelector('#ngSavePresetTitle');
    const summaryEl = savePresetDlg.querySelector('#ngSavePresetSummary');
    const nameInp = savePresetDlg.querySelector('#ngPresetNameInput');
    const descInp = savePresetDlg.querySelector('#ngPresetDescInput');
    const autoPairWrap = savePresetDlg.querySelector('#ngAutoPairWrap');
    const autoPairChk = savePresetDlg.querySelector('#ngAutoPairCheck');
    const tplSelWrap = savePresetDlg.querySelector('#ngTplSelectedOnlyWrap');
    const tplSelChk = savePresetDlg.querySelector('#ngTplSelectedOnlyCheck');
    const tplSelLbl = savePresetDlg.querySelector('#ngTplSelectedOnlyLabel');

    if (mode === 'template') {
      const selNodes = g.nodes.filter(n => selectedNodeIds.has(n.id));
      const canUseSel = selNodes.length >= 2 && selNodes.length < g.nodes.length;
      if (tplSelWrap && tplSelChk) {
        tplSelWrap.style.display = canUseSel ? 'flex' : 'none';
        tplSelChk.checked = Boolean(canUseSel && preferSelected);
        if (tplSelLbl) {
          tplSelLbl.textContent = tr(
            `仅将当前框选的 ${selNodes.length} 个节点与内部连线存为模板（取消勾选则保存整张画布）`,
            `Save only the ${selNodes.length} box-selected nodes & internal edges as template (uncheck for entire canvas)`
          );
        }
      }
      autoPairWrap.style.display = 'none';

      const refreshTplSummary = () => {
        const useSel = Boolean(canUseSel && tplSelChk?.checked);
        const pool = useSel ? selNodes : g.nodes;
        const partNames = pool.filter(n => n.type === 'part_design' || n.type === 'part_views' || n.type === 'live2d_layers').map(n => n.params?.partName || '未命名');
        titleEl.textContent = useSel
          ? tr(`💾 将框选的 ${pool.length} 个节点存为「自定义模板」`, `💾 Save ${pool.length} Selected Nodes as Template`)
          : tr('💾 保存当前画布为「整图模板」', '💾 Save Current Canvas as Template');
        summaryEl.textContent = useSel
          ? tr(
              `将保存所框选的 ${pool.length} 个节点坐标、内部连线与参数（含部件：${partNames.join(' / ') || '无'}）。`,
              `Saves ${pool.length} selected nodes, internal wires, and parameters (parts: ${partNames.join(' / ') || 'none'}).`
            )
          : tr(
              `将保存全部 ${pool.length} 个节点的坐标布局、连线关系与建模参数（含部件：${partNames.join(' / ') || '无'}）。`,
              `Saves all ${pool.length} nodes, wires, and modeling parameters (parts: ${partNames.join(' / ') || 'none'}).`
            );
        if (!nameInp.dataset.touched) {
          nameInp.value = useSel
            ? `${hooks.get().project.name || '自定义'} 选区模板`
            : `${hooks.get().project.name || '自定义'} 拆分模板`;
        }
        if (!descInp.dataset.touched) {
          descInp.value = partNames.length ? `包含：${partNames.join(' + ')}` : '';
        }
      };
      nameInp.dataset.touched = '';
      descInp.dataset.touched = '';
      nameInp.oninput = () => { nameInp.dataset.touched = '1'; };
      descInp.oninput = () => { descInp.dataset.touched = '1'; };
      if (tplSelChk) tplSelChk.onchange = refreshTplSummary;
      refreshTplSummary();
    } else {
      if (tplSelWrap) tplSelWrap.style.display = 'none';
      if (!selectedNodeIds.size) {
        hooks.toast(tr('请先在画布左键框选或点击要保存的节点，再存为分支预设', 'Box-select or click nodes on canvas first before saving a branch preset'));
        return;
      }
      titleEl.textContent = tr('🌿 保存选中节点为「自定义分支预设」', '🌿 Save Selected Nodes as Branch Preset');
      autoPairWrap.style.display = selectedNodeIds.size === 1 ? 'flex' : 'none';
      autoPairChk.checked = true;

      const updateBranchPreview = () => {
        try {
          const preview = extractBranchPreset(g, [...selectedNodeIds], {autoPair: autoPairChk.checked});
          const labels = preview.nodes.map(n => n.type === 'part_design' ? `拆件细化[${n.params.partName}]` : n.type === 'part_views' ? `拆图[${n.params.partName}]` : n.type === 'tripo_mesh' ? `${n.params.title || 'Tripo'} (${n.params.quality === 'smart' ? 'Smart' : 'HD'} ${(n.params.polyFaces || 0).toLocaleString()}面)` : NODE_SPECS[n.type]?.defaultTitle);
          summaryEl.textContent = `打包节点 (${preview.nodes.length})：${labels.join(' → ')}（后续按 Space 即可一键插入并自动接线）`;
          if (!nameInp.dataset.touched) nameInp.value = preview.name;
          if (!descInp.dataset.touched) descInp.value = labels.join(' → ');
        } catch (err) {
          summaryEl.textContent = err.message;
        }
      };
      nameInp.dataset.touched = '';
      descInp.dataset.touched = '';
      nameInp.oninput = () => { nameInp.dataset.touched = '1'; };
      descInp.oninput = () => { descInp.dataset.touched = '1'; };
      autoPairChk.onchange = updateBranchPreview;
      updateBranchPreview();
    }

    savePresetDlg.showModal();
    requestAnimationFrame(() => { nameInp.focus(); nameInp.select(); });
  }

  savePresetDlg.querySelector('#ngCancelSavePreset').onclick = () => savePresetDlg.close();
  savePresetDlg.querySelector('#ngCancelSavePresetBtn').onclick = () => savePresetDlg.close();
  savePresetDlg.querySelector('#ngSavePresetForm').onsubmit = async ev => {
    ev.preventDefault();
    const g = currentGraph();
    const name = savePresetDlg.querySelector('#ngPresetNameInput').value.trim();
    const description = savePresetDlg.querySelector('#ngPresetDescInput').value.trim();
    const autoPair = savePresetDlg.querySelector('#ngAutoPairCheck').checked;
    if (!name) return;

    try {
      if (saveModalMode === 'template') {
        const useSelectedOnly = Boolean(
          savePresetDlg.querySelector('#ngTplSelectedOnlyCheck')?.checked && selectedNodeIds.size >= 2
        );
        const sourceGraph = useSelectedOnly
          ? {
              ...g,
              nodes: g.nodes.filter(n => selectedNodeIds.has(n.id)),
              edges: g.edges.filter(e => selectedNodeIds.has(e.fromNode) && selectedNodeIds.has(e.toNode)),
            }
          : g;
        const tpl = serializeGraphAsTemplate(sourceGraph, {name, description});
        userPresets.templates.unshift(tpl);
        if (!useSelectedOnly) g.preset = `custom:${tpl.id}`;
        await persistUserPresets();
        if (!useSelectedOnly) $('#ngTemplateSelect').value = `custom:${tpl.id}`;
        hooks.changed();
        hooks.toast(
          useSelectedOnly
            ? tr(`✓ 已将框选的 ${sourceGraph.nodes.length} 个节点存为模板「${tpl.name}」`, `✓ Saved ${sourceGraph.nodes.length} selected nodes as template "${tpl.name}"`)
            : tr(`✓ 已保存整图模板「${tpl.name}」`, `✓ Saved template "${tpl.name}"`)
        );
      } else {
        const br = extractBranchPreset(g, [...selectedNodeIds], {name, description, autoPair});
        userPresets.branches.unshift(br);
        await persistUserPresets();
        hooks.toast(tr(`✓ 已保存分支预设「${br.name}」（按 Shift+A / Space 即可快速选用）`, `✓ Saved branch preset "${br.name}" (press Shift+A / Space to insert)`));
      }
      savePresetDlg.close();
    } catch (err) {
      hooks.toast(err.message);
    }
  };

  function renderManagePresetsModal() {
    const tplList = manageDlg.querySelector('#ngManageTemplateList');
    const brList = manageDlg.querySelector('#ngManageBranchList');
    tplList.replaceChildren();
    brList.replaceChildren();

    if (!userPresets.templates.length) {
      tplList.innerHTML = '<div style="color:#64748b;font-size:12px;padding:8px 0">暂未保存整图模板（可在工具栏点「💾 保存为模板」）</div>';
    } else {
      for (const tpl of userPresets.templates) {
        const row = document.createElement('div');
        row.className = 'ng-preset-row';
        row.innerHTML = `<div class="ng-preset-info"><strong></strong><small></small></div><div class="ng-preset-actions"></div>`;
        row.querySelector('strong').textContent = tpl.name;
        row.querySelector('small').textContent = tpl.description || `${tpl.nodes?.length || 0} 个节点`;
        const applyBtn = document.createElement('button');
        applyBtn.type = 'button';
        applyBtn.className = 'ng-btn primary';
        applyBtn.textContent = '套用';
        applyBtn.onclick = async () => {
          manageDlg.close();
          await applyTemplateByKey(`custom:${tpl.id}`);
        };
        const delBtn = document.createElement('button');
        delBtn.type = 'button';
        delBtn.className = 'ng-btn danger';
        delBtn.textContent = '删除';
        delBtn.onclick = async () => {
          userPresets.templates = userPresets.templates.filter(x => x.id !== tpl.id);
          await persistUserPresets();
          renderManagePresetsModal();
        };
        row.querySelector('.ng-preset-actions').append(applyBtn, delBtn);
        tplList.append(row);
      }
    }

    if (!userPresets.branches.length) {
      brList.innerHTML = '<div style="color:#64748b;font-size:12px;padding:8px 0">暂未保存自定义分支（选中节点后点「🌿 保存选中分支」或右键菜单保存）</div>';
    } else {
      for (const br of userPresets.branches) {
        const row = document.createElement('div');
        row.className = 'ng-preset-row';
        row.innerHTML = `<div class="ng-preset-info"><strong></strong><small></small></div><div class="ng-preset-actions"></div>`;
        row.querySelector('strong').textContent = br.name;
        row.querySelector('small').textContent = br.description || `${br.nodes?.length || 0} 个节点`;
        const insBtn = document.createElement('button');
        insBtn.type = 'button';
        insBtn.className = 'ng-btn amber';
        insBtn.textContent = '+ 插入画布';
        insBtn.onclick = () => {
          manageDlg.close();
          const g = currentGraph();
          pushUndo();
          const created = insertBranchPreset(g, br, {autoWire: true});
          selectedNodeIds.clear();
          for (const c of created) selectedNodeIds.add(c.id);
          hooks.changed();
          render();
          hooks.toast(`已插入分支「${br.name}」`);
        };
        const delBtn = document.createElement('button');
        delBtn.type = 'button';
        delBtn.className = 'ng-btn danger';
        delBtn.textContent = '删除';
        delBtn.onclick = async () => {
          userPresets.branches = userPresets.branches.filter(x => x.id !== br.id);
          await persistUserPresets();
          renderManagePresetsModal();
        };
        row.querySelector('.ng-preset-actions').append(insBtn, delBtn);
        brList.append(row);
      }
    }
  }

  manageDlg.querySelector('#ngCloseManage').onclick = () => manageDlg.close();
  manageDlg.querySelector('#ngCloseManageBtn').onclick = () => manageDlg.close();
  manageDlg.querySelector('#ngExportPresetsBtn').onclick = () => {
    const blob = new Blob([JSON.stringify(userPresets, null, 2)], {type: 'application/json'});
    hooks.download(blob, 'MorphoGem-NodePresets.json');
  };
  manageDlg.querySelector('#ngImportPresetsInput').onchange = async ev => {
    const file = ev.target.files?.[0];
    ev.target.value = '';
    if (!file) return;
    try {
      const parsed = JSON.parse(await file.text());
      const merge = (cur, inc) => {
        const m = new Map(cur.map(x => [x.id, x]));
        for (const item of Array.isArray(inc) ? inc : []) {
          if (item?.id && item?.name && Array.isArray(item?.nodes)) m.set(item.id, item);
        }
        return [...m.values()];
      };
      userPresets.templates = merge(userPresets.templates, parsed.templates);
      userPresets.branches = merge(userPresets.branches, parsed.branches);
      await persistUserPresets();
      renderManagePresetsModal();
      hooks.toast('✓ 已成功导入预设库');
    } catch {
      hooks.toast('预设 JSON 格式无效');
    }
  };

  // --- Image Upload Handling ---
  async function handleImageUpload(file, nodeId, viewKey = null, agentSource = null) {
    const removingMask = file === null && agentSource === 'mask_ref';
    if (!file && !removingMask) return;
    const original = agentSource && currentGraph();
    if (isNodeLocked(nodeId) || (agentSource && agentBusy())) {
      hooks.toast(tr('该节点正在执行任务中，暂时无法替换图片','This node is busy. Wait before replacing the image.'));
      return;
    }
    if (removingMask) {
      const {project,files} = hooks.get();
      const next = structuredClone(project);
      const nextFiles = new Map(files);
      const node = getNode(next.nodeGraph,nodeId);
      if (node?.type !== 'mask_ref' || !node.data?.image) return false;
      // Retain the node and its edges for projects that also use a manual branch.
      node.data.image = null;
      pruneUnusedGraphDocuments(next,nextFiles);
      validateProject(next);
      await hooks.commit(next,nextFiles);
      render();
      return true;
    }
    if (!['image/png', 'image/jpeg', 'image/webp'].includes(file.type) || file.size > 25 * 1024 * 1024) {
      hooks.toast(tr('请选择 25MB 以内的 PNG / JPG / WebP 图片','Choose a PNG / JPG / WebP image up to 25 MB.'));
      return;
    }
    const raw = new Uint8Array(await file.arrayBuffer());
    const ext = file.type === 'image/png' ? 'png' : file.type === 'image/webp' ? 'webp' : 'jpg';
    const info = await inspectImage(raw, ext);
    if (agentSource && (raw.byteLength > 8*1024*1024 || info.width*info.height > 16000000)) {
      throw Error(tr('主控输入每张图片最多 8 MiB、1600 万像素，请缩小后再试。','Each Master input is limited to 8 MiB and 16 MP. Resize the image and try again.'));
    }
    const {project: curP, files: curF} = hooks.get();
    const stale = () => Error(tr('工程已更改，请重新选择参考图。','Project changed. Choose the reference again.'));
    if (agentSource && original !== curP.nodeGraph) throw stale();
    const before = agentSource && snapshotState(original);
    const p = structuredClone(curP);
    const f = new Map(curF);
    const g = ensureNodeGraph(p);
    let node = getNode(g, nodeId);
    if (agentSource && !nodeId) {
      if (g.nodes.length >= 192) throw Error(tr('画布节点已达上限','Canvas is full'));
      node = createNode(agentSource,Math.min(0,...g.nodes.map(n=>n.x))-380,80);
      g.nodes.push(node);
    }
    if (agentSource && node?.type !== agentSource) throw stale();
    if (!node) return;

    const doc = await registerGraphDocument(p, f, file.name, raw, viewKey === '__mask__' ? 'mask_ref' : node.type);
    if (agentSource && (agentBusy() || original !== currentGraph() || snapshotState(original) !== before)) throw stale();
    const imgMeta = {...doc, mime: info.mime, width: info.width, height: info.height};

    if (viewKey === '__mask__') {
      node.data ??= {};
      node.data.maskImage = imgMeta;
    } else if (viewKey && node.data?.views) {
      node.data.views[viewKey] = imgMeta;
      node.data.confirmed = false;
    } else if (node.type === 'part_design') {
      node.data ??= {};
      node.data.revisions = Array.isArray(node.data.revisions) ? node.data.revisions : [];
      const nextVer = node.data.revisions.length + 1;
      const revId = `rev_${crypto.randomUUID().slice(0, 8)}`;
      node.data.revisions.push({
        id: revId,
        label: tr(`v${nextVer} 手绘`, `v${nextVer} edit`),
        note: file.name,
        createdAt: new Date().toISOString(),
        ...imgMeta,
      });
      if (node.data.revisions.length > 12) {
        node.data.revisions = node.data.revisions.slice(-12);
      }
      node.data.selectedRevisionId = revId;
      node.data.image = imgMeta;
      node.data.confirmed = false;
      node.data.confirmedRevisionId = '';
      node.data.completedStamp = nodeInputStamp(g, node.id);
    } else {
      node.data.image = imgMeta;
      if (node.type === 'source_image') {
        const stem = file.name.replace(/\.[^.]+$/, '').replace(/[\\/:*?"<>|\x00-\x1f]/g, '_').trim().slice(0, 80);
        if (stem && !/^(image|img|photo|pic|download|unnamed|untitled|screenshot|\d+)$/i.test(stem) && DEFAULT_PROJ_NAMES.has((p.name || '').trim())) {
          p.name = stem;
        }
      }
    }
    pruneUnusedGraphDocuments(p, f);
    validateProject(p);
    await hooks.commit(p, f);
    render();
    if (previewDlg.open && viewKey && viewKey !== '__mask__') {
      if (previewDlg.dataset.matrixMode === '1') {
        openMultiViewInspector(nodeId, viewKey, {matrixAll: true});
      } else if (previewDlg.dataset.nodeId === nodeId) {
        openMultiViewInspector(nodeId, viewKey, {matrixAll: false});
      }
    }
    if (designPreviewDlg.open && !viewKey && node.type === 'part_design' && designPreviewDlg.dataset.nodeId === nodeId) {
      openDesignPreview(nodeId);
    }
    if (!agentSource && !viewKey && node.type === 'mask_ref') {
      const dec = await decodeSmallImage(imgMeta, 256, {withColorBlocks: true});
      if (dec?.blocks?.length >= 2) {
        openMultiMaskSplitDialog(node.id);
      }
    }
    return true;
  }

  // --- Pixel Alpha Alignment Scanner & Multi-View Side-by-Side Comparison Lightbox ---
  async function scanViewAlphaBounds(imgUrl) {
    return new Promise(resolve => {
      const img = new Image();
      img.onload = () => {
        try {
          const nw = img.naturalWidth || 1024;
          const nh = img.naturalHeight || 1024;
          const scale = nh > 1024 ? 1024 / nh : 1;
          const cw = Math.max(1, Math.round(nw * scale));
          const ch = Math.max(1, Math.round(nh * scale));
          const cvs = document.createElement('canvas');
          cvs.width = cw;
          cvs.height = ch;
          const ctx = cvs.getContext('2d', {willReadFrequently: true});
          ctx.drawImage(img, 0, 0, cw, ch);
          const data = ctx.getImageData(0, 0, cw, ch).data;
          // Check whether image actually uses alpha transparency; if opaque (JPG/white-bg), detect non-white subject
          let transparentCount = 0;
          for (let i = 3; i < data.length; i += 64) {
            if (data[i] < 245) transparentCount++;
          }
          const hasAlpha = transparentCount > 8;
          let topRow = -1;
          let botRow = -1;
          let leftCol = cw;
          let rightCol = -1;
          for (let y = 0; y < ch; y++) {
            const rowOff = y * cw * 4;
            let hit = false;
            for (let x = 0; x < cw; x++) {
              const idx = rowOff + x * 4;
              const a = data[idx + 3];
              if (hasAlpha ? a >= 20 : (a >= 20 && (data[idx] < 246 || data[idx + 1] < 246 || data[idx + 2] < 246))) {
                hit = true;
                if (x < leftCol) leftCol = x;
                if (x > rightCol) rightCol = x;
              }
            }
            if (hit) {
              if (topRow < 0) topRow = y;
              botRow = y;
            }
          }
          if (topRow < 0 || rightCol < 0) {
            resolve(null);
            return;
          }
          const leftPx = Math.round(leftCol / scale);
          const rightPx = Math.round(rightCol / scale);
          const topPx = Math.round(topRow / scale);
          const botPx = Math.round(botRow / scale);
          resolve({
            width: nw,
            height: nh,
            leftPx,
            rightPx,
            topPx,
            botPx,
            spanW: Math.max(1, rightPx - leftPx + 1),
            spanH: Math.max(1, botPx - topPx + 1),
            topPct: (topRow / ch) * 100,
            botPct: ((botRow + 1) / ch) * 100,
            midPct: (((topRow + botRow + 1) * 0.5) / ch) * 100,
          });
        } catch {
          resolve(null);
        }
      };
      img.onerror = () => resolve(null);
      img.src = imgUrl;
    });
  }

  function syncInspectorLaserVisibility() {
    const show = Boolean(previewDlg.querySelector('#mvShowLaserChk')?.checked);
    for (const ln of previewDlg.querySelectorAll('.mv-laser-line')) {
      ln.style.display = show ? '' : 'none';
    }
  }

  previewDlg.querySelector('#mvShowLaserChk').onchange = () => syncInspectorLaserVisibility();
  for (const bgBtn of previewDlg.querySelectorAll('[data-mv-bg]')) {
    bgBtn.onclick = () => {
      const bg = bgBtn.dataset.mvBg || 'checker';
      previewDlg.querySelector('#mvSheetGrid').dataset.bg = bg;
      for (const subGrid of previewDlg.querySelectorAll('#mvMatrixStack .mv-sheet-grid')) {
        subGrid.dataset.bg = bg;
      }
      for (const b of previewDlg.querySelectorAll('[data-mv-bg]')) {
        b.classList.toggle('active', b === bgBtn);
      }
    };
  }

  function bindImageZoom(img, label) {
    img.tabIndex = 0;
    img.setAttribute('role', 'button');
    img.title = tr('点击放大单图', 'Click to enlarge');
    img.style.cursor = 'zoom-in';
    img.onclick = () => openImageZoom([{url: img.src, label: label()}], 0, img.parentElement.dataset.bg);
    img.onkeydown = ev => {
      if (ev.key === 'Enter' || ev.key === ' ') { ev.preventDefault(); img.click(); }
    };
  }

  function zoomShortcut(parent, action) {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'ng-zoom-shortcut';
    btn.dataset.allowWhenLocked = '1';
    btn.textContent = '🔍';
    btn.title = tr('放大查看单图', 'Enlarge image');
    btn.setAttribute('aria-label', btn.title);
    btn.onclick = ev => { ev.stopPropagation(); action(); };
    parent.append(btn);
  }

  function zoomView(node, key, background) {
    const items = getViewKeysForNode(node).map(k => ({
      key: k, url: fileUrl(node.data?.views?.[k]),
      label: `${node.params?.partName || node.id} · ${VIEW_FULL_LABELS[k] ? tr(...VIEW_FULL_LABELS[k]) : k}`,
    })).filter(item => item.url);
    openImageZoom(items, items.findIndex(item => item.key === key), background);
  }

  function buildInspectorRowGrid(g, node, gridEl, {highlightKey = null, activeBg = 'checker'} = {}) {
    const keys = getViewKeysForNode(node);
    const locked = isNodeLocked(node.id);
    gridEl.dataset.bg = activeBg;
    gridEl.classList.toggle('cols-3', keys.length === 3);
    gridEl.classList.toggle('cols-5', keys.length === 5);
    gridEl.classList.toggle('cols-6', keys.length === 6);
    gridEl.replaceChildren();

    const urlByKey = new Map();
    const cardByKey = new Map();

    for (const k of keys) {
      const doc = node.data?.views?.[k];
      const u = fileUrl(doc);
      if (u) urlByKey.set(k, u);

      const card = document.createElement('div');
      card.className = 'mv-slot-card';
      card.dataset.viewSlot = k;
      if (highlightKey === k) {
        card.style.borderColor = '#60a5fa';
        card.style.boxShadow = '0 0 0 1px rgba(96, 165, 250, 0.45)';
      }

      const head = document.createElement('div');
      head.className = 'mv-slot-head';
      const fullLbl = VIEW_FULL_LABELS[k] ? tr(VIEW_FULL_LABELS[k][0], VIEW_FULL_LABELS[k][1]) : k;
      const titleSpan = document.createElement('span');
      titleSpan.textContent = fullLbl;
      const alignBadge = document.createElement('span');
      alignBadge.className = 'mv-align-tag';
      alignBadge.hidden = true;
      head.append(titleSpan, alignBadge);

      const frame = document.createElement('div');
      frame.className = 'mv-img-frame';
      if (u) {
        const img = document.createElement('img');
        img.src = u;
        img.alt = k;
        const lnTop = document.createElement('div');
        lnTop.className = 'mv-laser-line top';
        lnTop.hidden = true;
        const lnMid = document.createElement('div');
        lnMid.className = 'mv-laser-line mid';
        lnMid.hidden = true;
        const lnBot = document.createElement('div');
        lnBot.className = 'mv-laser-line bot';
        lnBot.hidden = true;
        frame.append(img, lnTop, lnMid, lnBot);
        img.draggable = false;
        frame.style.cursor = 'zoom-in';
        frame.title = tr('点击放大单图', 'Click to enlarge');
        frame.onclick = () => zoomView(node, k, gridEl.dataset.bg);
        zoomShortcut(frame, frame.onclick);
      } else {
        const empty = document.createElement('div');
        empty.className = 'mv-empty-hint';
        empty.textContent = tr('尚未填入此视角\n点击下方「上传」或直接拖入图片', 'Empty view slot\nClick Upload or drop image here');
        empty.style.whiteSpace = 'pre-line';
        frame.append(empty);
      }

      const foot = document.createElement('div');
      foot.className = 'mv-slot-foot';
      const dimSpan = document.createElement('span');
      dimSpan.textContent = doc?.width ? `${doc.width}×${doc.height} px` : tr('未上传', 'Empty');
      const btnRow = document.createElement('div');
      btnRow.style.cssText = 'display:flex;gap:6px';

      if (!locked) {
        const repBtn = document.createElement('button');
        repBtn.type = 'button';
        repBtn.className = 'ng-btn';
        repBtn.style.cssText = 'height:24px;padding:0 8px;font-size:11px';
        repBtn.textContent = u ? tr('📂 替换', '📂 Replace') : tr('📂 上传', '📂 Upload');
        repBtn.onclick = () => {
          pendingUploadTarget = {nodeId: node.id, viewKey: k};
          previewDlg.querySelector('#ngReplaceViewInput').click();
        };
        btnRow.append(repBtn);
      }
      if (doc?.path) {
        const dlBtn = document.createElement('button');
        dlBtn.type = 'button';
        dlBtn.className = 'ng-btn';
        dlBtn.style.cssText = 'height:24px;padding:0 8px;font-size:11px';
        dlBtn.textContent = tr('⬇ 导出', '⬇ Save');
        dlBtn.onclick = () => {
          const bytes = hooks.get().files.get(doc.path);
          if (!bytes) return;
          const ext = /\.webp$/i.test(doc.path) ? 'webp' : /\.jpe?g$/i.test(doc.path) ? 'jpg' : 'png';
          const safePart = (node.params?.partName || node.id).replace(/[\\/:*?"<>|\s]+/g, '_');
          hooks.download?.(new Blob([bytes], {type: doc.mime || 'image/png'}), `${safePart}_${k}.${ext}`);
        };
        btnRow.append(dlBtn);
      }

      foot.append(dimSpan, btnRow);
      card.append(head, frame, foot);

      if (!locked) {
        card.ondragover = ev => { ev.preventDefault(); card.style.borderColor = '#38bdf8'; };
        card.ondragleave = () => { card.style.borderColor = highlightKey === k ? '#60a5fa' : ''; };
        card.ondrop = ev => {
          ev.preventDefault();
          card.style.borderColor = highlightKey === k ? '#60a5fa' : '';
          const file = ev.dataTransfer?.files?.[0];
          if (file) void handleImageUpload(file, node.id, k);
        };
      }

      gridEl.append(card);
      cardByKey.set(k, {card, alignBadge, frame});
    }

    return {keys, urlByKey, cardByKey};
  }

  async function scanAndAnnotateRowAlignment(rowSpec, token) {
    const {keys, urlByKey, cardByKey} = rowSpec;
    const boundsMap = new Map();
    for (const [k, u] of urlByKey) {
      const b = await scanViewAlphaBounds(u);
      if (b) boundsMap.set(k, b);
    }
    if (previewDlg.dataset.scanToken !== token) return null;
    const refKey = boundsMap.has('front')
      ? 'front'
      : ([...boundsMap.keys()].find(k => k !== 'top' && k !== 'bottom') || [...boundsMap.keys()][0]);
    const refB = refKey ? boundsMap.get(refKey) : null;
    if (!refB) return {loaded: 0, total: keys.length, maxDiffPx: 0};

    const sideWidths = ['left', 'right', 'side'].map(k => boundsMap.get(k)?.spanW).filter(Boolean);
    const sideW = sideWidths.length ? Math.round(sideWidths.reduce((a, b) => a + b, 0) / sideWidths.length) : 0;

    let maxDiffPx = 0;
    for (const [k, {alignBadge, frame}] of cardByKey) {
      const isAxial = (k === 'top' || k === 'bottom') && refKey !== 'top' && refKey !== 'bottom';
      const lnTop = frame.querySelector('.mv-laser-line.top');
      const lnMid = frame.querySelector('.mv-laser-line.mid');
      const lnBot = frame.querySelector('.mv-laser-line.bot');
      if (lnTop && lnMid && lnBot) {
        if (isAxial) {
          lnTop.hidden = true;
          lnMid.hidden = true;
          lnBot.hidden = true;
        } else {
          lnTop.style.top = `${refB.topPct.toFixed(2)}%`;
          lnMid.style.top = `${refB.midPct.toFixed(2)}%`;
          lnBot.style.top = `${refB.botPct.toFixed(2)}%`;
          lnTop.hidden = false;
          lnMid.hidden = false;
          lnBot.hidden = false;
        }
      }
      const curB = boundsMap.get(k);
      if (!curB) continue;
      if (k === refKey) {
        alignBadge.hidden = false;
        alignBadge.className = 'mv-align-tag ok';
        alignBadge.textContent = tr(`基准 Y:${curB.topPx}~${curB.botPx}`, `Ref Y:${curB.topPx}~${curB.botPx}`);
      } else if (isAxial) {
        const useZ = sideW > 0 && sideW > refB.spanW;
        const delta = useZ ? Math.abs(curB.spanH - sideW) : Math.abs(curB.spanW - refB.spanW);
        if (delta > maxDiffPx) maxDiffPx = delta;
        alignBadge.hidden = false;
        if (delta <= 6) {
          alignBadge.className = 'mv-align-tag ok';
          alignBadge.textContent = tr(`✓ XZ对齐 (Δ${delta}px)`, `✓ XZ OK (Δ${delta}px)`);
        } else {
          alignBadge.className = 'mv-align-tag warn';
          alignBadge.textContent = tr(`⚠ XZ差 Δ${delta}px`, `⚠ XZ Δ${delta}px`);
        }
      } else {
        const dTop = Math.abs(curB.topPx - refB.topPx);
        const dBot = Math.abs(curB.botPx - refB.botPx);
        const worst = Math.max(dTop, dBot);
        if (worst > maxDiffPx) maxDiffPx = worst;
        alignBadge.hidden = false;
        if (worst <= 4) {
          alignBadge.className = 'mv-align-tag ok';
          alignBadge.textContent = tr(`✓ 对齐 (Δ${worst}px)`, `✓ Aligned (Δ${worst}px)`);
        } else {
          alignBadge.className = 'mv-align-tag warn';
          alignBadge.textContent = tr(`⚠ Δ顶${dTop}/底${dBot}px`, `⚠ ΔT${dTop}/B${dBot}px`);
        }
      }
    }
    return {loaded: boundsMap.size, total: keys.length, maxDiffPx};
  }

  let galleryFilterMode = 'all'; // 'all' | 'ready' | 'pending'
  let galleryCompactGrid = false;

  function buildDesignMasterSlotCard(designNode) {
    const card = document.createElement('div');
    card.className = 'mv-slot-card mv-design-master-slot';
    const doc = designNode?.data?.image;
    const u = fileUrl(doc);
    const revs = Array.isArray(designNode?.data?.revisions) ? designNode.data.revisions : [];
    const curRev = revs.find(r => r.id === designNode?.data?.selectedRevisionId) || revs[revs.length - 1] || null;
    const confirmed = Boolean(designNode?.data?.confirmed);

    const head = document.createElement('div');
    head.className = 'mv-slot-head';
    const titleSpan = document.createElement('span');
    titleSpan.textContent = `🎨 ${tr('拆分细化母版', 'Split Master')} ${curRev?.label || ''}`.trim();
    const tag = document.createElement('span');
    tag.className = 'mv-align-tag ' + (confirmed ? 'ok' : u ? 'warn' : '');
    tag.textContent = confirmed ? tr('✓ 已定稿', '✓ Confirmed') : u ? tr('待确认', 'Pending') : tr('待生成', 'Empty');
    head.append(titleSpan, tag);

    const frame = document.createElement('div');
    frame.className = 'mv-img-frame';
    if (u) {
      const img = document.createElement('img');
      img.src = u;
      img.alt = designNode.params?.partName || 'master';
      frame.style.cursor = 'zoom-in';
      frame.title = tr('点击放大检视拆分件高清母版图', 'Click to inspect high-res part design master');
      frame.onclick = () => openDesignPreview(designNode.id);
      frame.append(img);
    } else {
      const empty = document.createElement('div');
      empty.className = 'mv-empty-hint';
      empty.textContent = tr('尚未生成拆分件母版图', 'Master design not generated yet');
      frame.append(empty);
    }

    const foot = document.createElement('div');
    foot.className = 'mv-slot-foot';
    const dimSpan = document.createElement('span');
    dimSpan.textContent = doc?.width ? `${doc.width}×${doc.height} px` : tr('未上传', 'Empty');
    const actSpan = document.createElement('div');
    actSpan.style.cssText = 'display:flex;gap:5px';
    if (u) {
      const zoomBtn = document.createElement('button');
      zoomBtn.type = 'button';
      zoomBtn.className = 'ng-btn';
      zoomBtn.style.cssText = 'height:22px;padding:0 7px;font-size:10.5px';
      zoomBtn.textContent = tr('🔍 大图', '🔍 Zoom');
      zoomBtn.onclick = () => openDesignPreview(designNode.id);
      actSpan.append(zoomBtn);
    }
    foot.append(dimSpan, actSpan);
    card.append(head, frame, foot);
    return card;
  }

  function openMultiViewInspector(nodeId = null, highlightKey = null, {matrixAll = false} = {}) {
    const g = currentGraph();
    const {files} = hooks.get();
    const viewNodes = g.nodes.filter(n => n.type === 'part_views' || n.type === 'balance_views');
    const designNodes = g.nodes.filter(n => n.type === 'part_design');
    if (!viewNodes.length && !designNodes.length) {
      hooks.toast(tr('当前画布没有拆件或视图节点', 'No split or view nodes on canvas'));
      return;
    }

    // Build unified gallery entries pairing part_design + part_views, plus standalone part_design & balance_views
    const pairedDesignIds = new Set();
    const galleryEntries = [];
    for (const vn of viewNodes) {
      if (vn.type === 'balance_views') continue;
      const se = incomingEdges(g, vn.id, 'source')[0];
      const up = se ? getNode(g, se.fromNode) : null;
      const pd = up?.type === 'part_design' ? up : null;
      if (pd) pairedDesignIds.add(pd.id);
      const keys = getViewKeysForNode(vn);
      const loadedCnt = keys.filter(k => vn.data?.views?.[k]?.path && files.has(vn.data.views[k].path)).length;
      const hasDesignImg = Boolean(pd?.data?.image?.path && files.has(pd.data.image.path));
      galleryEntries.push({
        keyId: vn.id,
        primaryNode: vn,
        designNode: pd,
        viewsNode: vn,
        label: vn.params?.partName || pd?.params?.partName || vn.id,
        loadedCnt,
        totalSlots: keys.length,
        hasDesignImg,
        hasAnyResult: loadedCnt > 0 || hasDesignImg,
        needsAttention: Boolean((pd && hasDesignImg && !pd.data?.confirmed) || (!loadedCnt && !hasDesignImg)),
      });
    }
    for (const pd of designNodes) {
      if (pairedDesignIds.has(pd.id)) continue;
      const hasDesignImg = Boolean(pd.data?.image?.path && files.has(pd.data.image.path));
      galleryEntries.push({
        keyId: pd.id,
        primaryNode: pd,
        designNode: pd,
        viewsNode: null,
        label: pd.params?.partName || pd.id,
        loadedCnt: 0,
        totalSlots: 0,
        hasDesignImg,
        hasAnyResult: hasDesignImg,
        needsAttention: Boolean(!hasDesignImg || !pd.data?.confirmed),
      });
    }
    for (const bn of viewNodes.filter(n => n.type === 'balance_views')) {
      const keys = getViewKeysForNode(bn);
      const loadedCnt = keys.filter(k => bn.data?.views?.[k]?.path && files.has(bn.data.views[k].path)).length;
      galleryEntries.push({
        keyId: bn.id,
        primaryNode: bn,
        designNode: null,
        viewsNode: bn,
        label: guideLabel(bn),
        loadedCnt,
        totalSlots: keys.length,
        hasDesignImg: false,
        hasAnyResult: loadedCnt > 0,
        needsAttention: loadedCnt === 0,
      });
    }

    const rawSingle = nodeId ? getNode(g, nodeId) : viewNodes[0];
    const targetSingle = rawSingle && (rawSingle.type === 'part_views' || rawSingle.type === 'balance_views')
      ? rawSingle
      : (viewNodes[0] || null);
    const isMatrix = matrixAll || !targetSingle;

    previewDlg.dataset.nodeId = targetSingle?.id || galleryEntries[0]?.keyId || '';
    previewDlg.dataset.matrixMode = isMatrix ? '1' : '0';

    const singleBtn = previewDlg.querySelector('#mvScopeSingleBtn');
    const matrixBtn = previewDlg.querySelector('#mvScopeMatrixBtn');
    const singleCols = targetSingle ? getViewKeysForNode(targetSingle).length : 4;
    singleBtn.hidden = !targetSingle;
    singleBtn.textContent = tr(`当前部件 (1×${singleCols})`, `Single Node (1×${singleCols})`);
    matrixBtn.textContent = tr(`🖼️ 全部拆件与视图总览 (${galleryEntries.length}组)`, `🖼️ All Parts Gallery (${galleryEntries.length} sets)`);
    singleBtn.classList.toggle('active', !isMatrix);
    matrixBtn.classList.toggle('active', isMatrix);
    singleBtn.onclick = () => openMultiViewInspector(previewDlg.dataset.nodeId, null, {matrixAll: false});
    matrixBtn.onclick = () => openMultiViewInspector(previewDlg.dataset.nodeId, null, {matrixAll: true});

    previewDlg.querySelector('#mvShowLaserLabel').textContent = tr(
      '📏 显示像素上下对齐激光参考线',
      '📏 Show Top/Bottom Pixel Alignment Laser Lines'
    );
    previewDlg.querySelector('#mvBgLabel').textContent = tr('检视底色:', 'Backdrop:');
    previewDlg.querySelector('#mvFooterTip').textContent = tr(
      '点击图片放大，滚轮缩放，左右键切图。拖入本地图片可替换槽位。',
      'Click to enlarge, scroll to zoom, use arrow keys to browse. Drop an image to replace a slot.'
    );
    previewDlg.querySelector('#ngClosePreviewBtn').textContent = tr('关闭检视窗', 'Close Inspector');

    const gridEl = previewDlg.querySelector('#mvSheetGrid');
    const stackEl = previewDlg.querySelector('#mvMatrixStack');
    const activeBg = previewDlg.querySelector('[data-mv-bg].active')?.dataset?.mvBg || 'checker';
    const summaryEl = previewDlg.querySelector('#mvAlignSummary');
    const token = String(Date.now()) + Math.random();
    previewDlg.dataset.scanToken = token;

    const mvExpBtn = previewDlg.querySelector('#mvExportViewsBtn');
    if (mvExpBtn) {
      mvExpBtn.textContent = isMatrix
        ? tr('📤 批量导出全角色所有视图 (.zip)', '📤 Export All Character Views (.zip)')
        : tr('📤 打包导出当前部件视图 (.zip)', '📤 Export Current Part Views (.zip)');
      mvExpBtn.onclick = () => {
        if (isMatrix) exportViewNodesZip(galleryEntries.map(e => e.viewsNode?.id || e.designNode?.id).filter(Boolean), {includeInputs: true});
        else if (targetSingle) exportViewNodesZip([targetSingle.id]);
      };
    }

    if (!isMatrix) {
      stackEl.hidden = true;
      gridEl.hidden = false;
      const partLabel = targetSingle.type === 'balance_views'
        ? guideLabel(targetSingle)
        : (targetSingle.params?.partName || tr('部件四视图', 'Part 4-View Sheet'));
      previewDlg.querySelector('#ngPreviewTitle').textContent = tr(
        `🔍 多视图同屏展开对比 · ${partLabel}`,
        `🔍 Side-by-Side Multi-View Inspector · ${partLabel}`
      );
      summaryEl.textContent = tr('正在扫描像素边界…', 'Scanning pixel alignment…');
      const rowSpec = buildInspectorRowGrid(g, targetSingle, gridEl, {highlightKey, activeBg});
      if (!previewDlg.open) previewDlg.showModal();
      void (async () => {
        const res = await scanAndAnnotateRowAlignment(rowSpec, token);
        if (!res) return;
        syncInspectorLaserVisibility();
        summaryEl.textContent = res.loaded === 0
          ? tr('上传视图后自动检测头顶与脚底像素对齐度', 'Upload views to inspect top/bottom alignment')
          : res.maxDiffPx <= 4
            ? tr(`✓ 已加载 ${res.loaded}/${res.total} 视角 · 像素上下基准线已对齐 (Δ≤${res.maxDiffPx}px)`, `✓ ${res.loaded}/${res.total} views aligned (max Δ${res.maxDiffPx}px)`)
            : tr(`⚠ 检测到最大高度偏差 ${res.maxDiffPx}px`, `⚠ Max height delta ${res.maxDiffPx}px`);
      })();
      return;
    }

    // Unified All-Parts Split + Multi-View Visual Gallery!
    gridEl.hidden = true;
    stackEl.hidden = false;
    stackEl.replaceChildren();
    previewDlg.querySelector('#ngPreviewTitle').textContent = tr(
      `🖼️ 全角色拆件与多视图效果总览（共 ${galleryEntries.length} 组部件）`,
      `🖼️ All-Parts Split & Multi-View Gallery (${galleryEntries.length} Parts)`
    );
    summaryEl.textContent = tr(`正在扫描全角色 ${galleryEntries.length} 组部件…`, `Scanning all ${galleryEntries.length} parts…`);

    const readyEntryCnt = galleryEntries.filter(e => e.hasAnyResult).length;
    const pendingEntryCnt = galleryEntries.filter(e => e.needsAttention).length;

    // Sticky Quick Filter + Density + Quick-Jump Part Chips Bar
    const navBar = document.createElement('div');
    navBar.className = 'mv-gallery-nav';
    const navTop = document.createElement('div');
    navTop.className = 'mv-gallery-nav-top';

    const filterGroup = document.createElement('div');
    filterGroup.style.cssText = 'display:flex;gap:5px;flex-wrap:wrap;align-items:center';
    const filters = [
      ['all', tr(`全部部件 (${galleryEntries.length})`, `All (${galleryEntries.length})`)],
      ['ready', tr(`✓ 已有效果图 (${readyEntryCnt})`, `✓ Ready (${readyEntryCnt})`)],
      ['pending', tr(`⏳ 待确认/待生成 (${pendingEntryCnt})`, `⏳ Pending (${pendingEntryCnt})`)],
    ];
    for (const [fKey, fLabel] of filters) {
      const fb = document.createElement('button');
      fb.type = 'button';
      fb.className = 'ng-pill' + (galleryFilterMode === fKey ? ' active' : '');
      fb.dataset.galFilter = fKey;
      fb.textContent = fLabel;
      fb.onclick = () => {
        galleryFilterMode = fKey;
        for (const b of filterGroup.querySelectorAll('[data-gal-filter]')) {
          b.classList.toggle('active', b === fb);
        }
        applyGalleryFilter();
      };
      filterGroup.append(fb);
    }

    const densityBtn = document.createElement('button');
    densityBtn.type = 'button';
    densityBtn.id = 'mvGalleryDensityBtn';
    densityBtn.className = 'ng-pill' + (galleryCompactGrid ? ' active' : '');
    densityBtn.textContent = galleryCompactGrid
      ? tr('▦ 紧凑双列画廊（点击切大图）', '▦ Compact 2-Col (Switch Large)')
      : tr('▤ 标准大图行（点击切双列总览）', '▤ Large Rows (Switch 2-Col)');
    navTop.append(filterGroup, densityBtn);

    const chipsStrip = document.createElement('div');
    chipsStrip.className = 'mv-gallery-chips';
    navBar.append(navTop, chipsStrip);
    stackEl.append(navBar);

    const cardsWrap = document.createElement('div');
    cardsWrap.id = 'mvMatrixCardsWrap';
    cardsWrap.className = 'mv-matrix-cards-wrap' + (galleryCompactGrid ? ' compact-grid' : '');
    stackEl.append(cardsWrap);

    densityBtn.onclick = () => {
      galleryCompactGrid = !galleryCompactGrid;
      cardsWrap.classList.toggle('compact-grid', galleryCompactGrid);
      densityBtn.classList.toggle('active', galleryCompactGrid);
      densityBtn.textContent = galleryCompactGrid
        ? tr('▦ 紧凑双列画廊（点击切大图）', '▦ Compact 2-Col (Switch Large)')
        : tr('▤ 标准大图行（点击切双列总览）', '▤ Large Rows (Switch 2-Col)');
    };

    const srcDoc = g.nodes.find(x => x.type === 'source_image')?.data?.image || null;
    const rowSpecs = [];
    const blockRefs = [];

    galleryEntries.forEach((entry, idx) => {
      const {viewsNode: vn, designNode: pd, primaryNode} = entry;
      const block = document.createElement('div');
      block.className = 'mv-matrix-row-block';
      block.dataset.entryKey = entry.keyId;
      block.dataset.hasResult = entry.hasAnyResult ? '1' : '0';
      block.dataset.needsAttention = entry.needsAttention ? '1' : '0';

      // Quick-jump chip
      const chip = document.createElement('button');
      chip.type = 'button';
      chip.className = 'mv-jump-chip' + (entry.hasAnyResult ? ' ready' : '');
      chip.textContent = `${idx + 1}. ${entry.label}`;
      chip.onclick = () => {
        if (block.hidden) {
          galleryFilterMode = 'all';
          for (const b of filterGroup.querySelectorAll('[data-gal-filter]')) {
            b.classList.toggle('active', b.dataset.galFilter === 'all');
          }
          applyGalleryFilter();
        }
        block.scrollIntoView({behavior: 'smooth', block: 'start'});
        block.classList.add('mv-row-highlight');
        setTimeout(() => block.classList.remove('mv-row-highlight'), 1200);
      };
      chipsStrip.append(chip);

      const rHead = document.createElement('div');
      rHead.className = 'mv-matrix-row-head';

      const badge = document.createElement('div');
      badge.className = 'mv-matrix-part-badge';

      // Show color dot + live mini highlight if masked!
      const maskOwner = vn || pd;
      const mEdge = maskOwner ? incomingEdges(g, maskOwner.id).find(e => e.toPort === 'mask') : null;
      const mNode = mEdge ? getNode(g, mEdge.fromNode) : null;
      const mDoc = mNode?.data?.image || maskOwner?.data?.maskImage || null;
      if (mDoc && maskOwner) {
        const miniM = document.createElement('canvas');
        miniM.width = 34;
        miniM.height = 34;
        miniM.style.cssText = 'width:28px;height:28px;border-radius:4px;border:1px solid #4772b3;background:#161616';
        void paintLiveMaskHighlightThumb(miniM, srcDoc, mDoc, maskOwner.params?.maskMode || 'auto', maskOwner.params?.maskColor || '#ff3b30', 48);
        badge.append(miniM);
        if (maskOwner.params?.maskMode === 'color' && maskOwner.params?.maskColor) {
          const sw = document.createElement('span');
          sw.className = 'ng-mask-chip';
          sw.innerHTML = `<span class="ng-mask-chip-dot" style="background:${maskOwner.params.maskColor}"></span>${maskOwner.params.maskColor}`;
          badge.append(sw);
        }
      }

      const nameTxt = document.createElement('span');
      nameTxt.textContent = vn?.type === 'balance_views'
        ? `📐 ${entry.label}`
        : `✂️ ${entry.label}`;
      badge.append(nameTxt);

      const progTag = document.createElement('span');
      progTag.className = 'mv-align-tag ' + (entry.hasAnyResult ? 'ok' : '');
      const partsStat = [];
      if (pd) partsStat.push(entry.hasDesignImg ? (pd.data?.confirmed ? tr('母版已定稿', 'Master ✓') : tr('母版待确认', 'Master Ready')) : tr('母版待出', 'No Master'));
      if (vn) partsStat.push(`${entry.loadedCnt}/${entry.totalSlots}${tr('视', 'v')}`);
      progTag.textContent = partsStat.join(' · ');
      badge.append(progTag);

      const rowActWrap = document.createElement('div');
      rowActWrap.style.cssText = 'display:flex;gap:5px;align-items:center;flex-wrap:wrap';

      if (pd && entry.hasDesignImg && !isNodeLocked(pd.id)) {
        const cfmBtn = document.createElement('button');
        cfmBtn.type = 'button';
        cfmBtn.className = 'ng-btn ' + (pd.data?.confirmed ? 'emerald' : 'amber');
        cfmBtn.style.cssText = 'height:24px;padding:0 8px;font-size:11px';
        cfmBtn.textContent = pd.data?.confirmed ? tr('✅ 已定稿', '✅ Confirmed') : tr('✓ 确认定稿', '✓ Confirm');
        cfmBtn.onclick = () => {
          pushUndo();
          pd.params.requireConfirm = true;
          pd.data.confirmed = !Boolean(pd.data.confirmed);
          pd.data.confirmedRevisionId = pd.data.confirmed ? (pd.data.selectedRevisionId || '') : '';
          hooks.changed();
          render();
          openMultiViewInspector(previewDlg.dataset.nodeId, null, {matrixAll: true});
        };
        rowActWrap.append(cfmBtn);
      }

      const locateBtn = document.createElement('button');
      locateBtn.type = 'button';
      locateBtn.className = 'ng-btn';
      locateBtn.style.cssText = 'height:24px;padding:0 8px;font-size:11px';
      locateBtn.title = tr('关闭总览并在画布中居中聚焦此节点', 'Locate & center this node on the canvas');
      locateBtn.textContent = tr('🎯 定位节点', '🎯 Locate');
      locateBtn.onclick = () => {
        if (previewDlg.open) previewDlg.close();
        setSingleSelection(primaryNode.id);
        bringNodeToFront(primaryNode.id);
        fitCanvas(true);
      };
      rowActWrap.append(locateBtn);

      const expRowBtn = document.createElement('button');
      expRowBtn.type = 'button';
      expRowBtn.className = 'ng-btn';
      expRowBtn.style.cssText = 'height:24px;padding:0 8px;font-size:11px';
      expRowBtn.textContent = tr('📤 导出', '📤 Export');
      expRowBtn.onclick = () => exportViewNodesZip([vn?.id, pd?.id].filter(Boolean));
      rowActWrap.append(expRowBtn);

      if (vn) {
        const focusOneBtn = document.createElement('button');
        focusOneBtn.type = 'button';
        focusOneBtn.className = 'ng-btn';
        focusOneBtn.style.cssText = 'height:24px;padding:0 8px;font-size:11px';
        focusOneBtn.textContent = tr('仅看此部件', 'Focus');
        focusOneBtn.onclick = () => openMultiViewInspector(vn.id, null, {matrixAll: false});
        rowActWrap.append(focusOneBtn);
      }

      rHead.append(badge, rowActWrap);

      const subGrid = document.createElement('div');
      subGrid.className = 'mv-sheet-grid';
      if (vn) {
        const spec = buildInspectorRowGrid(g, vn, subGrid, {
          highlightKey: vn.id === nodeId ? highlightKey : null,
          activeBg,
        });
        if (pd) {
          subGrid.prepend(buildDesignMasterSlotCard(pd));
          subGrid.classList.add('has-master');
        }
        rowSpecs.push(spec);
      } else if (pd) {
        subGrid.dataset.bg = activeBg;
        subGrid.classList.add('design-only-grid');
        subGrid.append(buildDesignMasterSlotCard(pd));
      }

      block.append(rHead, subGrid);
      cardsWrap.append(block);
      blockRefs.push({block, chip, entry});
    });

    function applyGalleryFilter() {
      let visibleCount = 0;
      for (const {block, chip, entry} of blockRefs) {
        const show = galleryFilterMode === 'all'
          || (galleryFilterMode === 'ready' && entry.hasAnyResult)
          || (galleryFilterMode === 'pending' && entry.needsAttention);
        block.hidden = !show;
        chip.classList.toggle('dimmed', !show);
        if (show) visibleCount++;
      }
      const oldEmpty = cardsWrap.querySelector('.mv-gallery-empty-filter');
      if (oldEmpty) oldEmpty.remove();
      if (visibleCount === 0) {
        const emp = document.createElement('div');
        emp.className = 'mv-gallery-empty-filter';
        emp.textContent = tr('当前筛选条件下没有匹配的部件，请切回「全部部件」查看。', 'No matching parts under this filter.');
        cardsWrap.append(emp);
      }
    }
    applyGalleryFilter();

    if (!previewDlg.open) previewDlg.showModal();
    void (async () => {
      let totalLoaded = 0;
      let totalSlots = 0;
      let worstPx = 0;
      for (const sp of rowSpecs) {
        const r = await scanAndAnnotateRowAlignment(sp, token);
        if (!r) return;
        totalLoaded += r.loaded;
        totalSlots += r.total;
        if (r.maxDiffPx > worstPx) worstPx = r.maxDiffPx;
      }
      syncInspectorLaserVisibility();
      const masterCnt = galleryEntries.filter(e => e.hasDesignImg).length;
      summaryEl.textContent = tr(
        `✓ 共展开 ${galleryEntries.length} 组部件（母版已出 ${masterCnt} 件 · 视图已就绪 ${totalLoaded}/${totalSlots} 张${totalLoaded ? ` · 最大对齐偏差 ${worstPx}px` : ''}）`,
        `✓ ${galleryEntries.length} parts (${masterCnt} masters · ${totalLoaded}/${totalSlots} views ready)`
      );
    })();
  }

  // --- Mask Color Eyedropper Modal ---
  function openMaskColorPicker(maskUrl, onPick) {
    if (!maskUrl) {
      hooks.toast(tr('请先上传或连入 Mask 遮罩图后再吸取颜色', 'Upload or connect a Mask image first'));
      return;
    }
    const cvs = maskPickerDlg.querySelector('#ngMaskPickerCanvas');
    const img = new Image();
    img.onload = () => {
      cvs.width = img.naturalWidth || 512;
      cvs.height = img.naturalHeight || 512;
      const ctx = cvs.getContext('2d', {willReadFrequently: true});
      ctx.clearRect(0, 0, cvs.width, cvs.height);
      ctx.drawImage(img, 0, 0);
      cvs.onclick = ev => {
        const rect = cvs.getBoundingClientRect();
        const px = Math.max(0, Math.min(cvs.width - 1, Math.floor(((ev.clientX - rect.left) / Math.max(1, rect.width)) * cvs.width)));
        const py = Math.max(0, Math.min(cvs.height - 1, Math.floor(((ev.clientY - rect.top) / Math.max(1, rect.height)) * cvs.height)));
        const [r, g2, b] = ctx.getImageData(px, py, 1, 1).data;
        const hex = '#' + [r, g2, b].map(v => v.toString(16).padStart(2, '0')).join('');
        onPick(hex);
        maskPickerDlg.close();
      };
      maskPickerDlg.showModal();
    };
    img.src = maskUrl;
  }

  // --- Live Interactive Body Proportion Designer Studio ---
  let propPreviewTheme = 'light';
  const PROP_SLIDER_DEFS = [
    {key: 'headRatio', min: 1.5, max: 9.5, step: 0.1, hi: true, zh: '头身比 (总高 = N头)', en: 'Head-Body Ratio (H)'},
    {key: 'shoulderWidth', min: 0.60, max: 2.60, step: 0.01, hi: true, zh: '肩宽 (×头宽倍数)', en: 'Shoulder Width (×HW)'},
    {key: 'chestWidth', min: 0.60, max: 2.25, step: 0.01, hi: false, zh: '胸廓宽 (×头宽倍数)', en: 'Chest Width (×HW)'},
    {key: 'waistWidth', min: 0.40, max: 1.85, step: 0.01, hi: false, zh: '腰宽 (×头宽倍数)', en: 'Waist Width (×HW)'},
    {key: 'hipWidth', min: 0.60, max: 2.20, step: 0.01, hi: true, zh: '胯宽/骨盆 (×头宽)', en: 'Hip / Pelvis (×HW)'},
    {key: 'legRatio', min: 0.30, max: 0.68, step: 0.01, hi: true, zh: '腿长占比 (占无头身)', en: 'Leg Ratio (of Body)'},
    {key: 'headWidth', min: 0.55, max: 1.22, step: 0.01, hi: false, zh: '脸宽/头圆度 (×头高)', en: 'Head Width / Round'},
    {key: 'neckLen', min: 0.02, max: 0.36, step: 0.01, hi: false, zh: '脖子长度 (×头高)', en: 'Neck Length (×H)'},
    {key: 'limbThickness', min: 0.50, max: 1.65, step: 0.01, hi: false, zh: '四肢与手脚粗细', en: 'Limb & Foot Volume'},
    {key: 'armSpan', min: 0.70, max: 1.22, step: 0.01, hi: false, zh: '手臂长度系数', en: 'Arm Length Factor'},
  ];

  function openProportionStudio({autoEnableIfOff = true} = {}) {
    const g = currentGraph();
    const curSpec = ensureGraphProportionSpec(g);
    let draft = structuredClone(curSpec);
    if (autoEnableIfOff && !draft.enabled) {
      draft.enabled = true;
      if (!draft.archetype || draft.archetype === 'keep') draft.archetype = 'anime_fem_68';
    }

    const stageBox = propStudioDlg.querySelector('#propPreviewStage');
    const cvs = propStudioDlg.querySelector('#propStudioCanvas');
    const underlayImg = propStudioDlg.querySelector('#propUnderlayImg');
    const underlayChk = propStudioDlg.querySelector('#propShowUnderlayChk');
    const underlayOp = propStudioDlg.querySelector('#propUnderlayOpacity');
    const enableChk = propStudioDlg.querySelector('#propEnableChk');
    const enableBanner = propStudioDlg.querySelector('#propEnableBanner');
    const pillsWrap = propStudioDlg.querySelector('#propArchetypePills');
    const sliderList = propStudioDlg.querySelector('#propSliderList');
    const metricBar = propStudioDlg.querySelector('#propLiveMetricBar');

    // Bilingual static labels
    propStudioDlg.querySelector('#propStudioTitle').textContent = tr(
      '🧍 可视化体型与头身比实时设计器（所见即导出给 AI 的精确标尺图）',
      '🧍 Live Parametric Body Proportion Studio (WYSIWYG Orthographic Ruler)'
    );
    propStudioDlg.querySelector('#propThemeLightBtn').textContent = tr('⬜ 标准白底 (AI导出同款)', '⬜ Light Chart (AI Export)');
    propStudioDlg.querySelector('#propThemeDarkBtn').textContent = tr('🟦 蓝图深色', '🟦 Blueprint Dark');
    propStudioDlg.querySelector('#propUnderlayLbl').textContent = tr('叠底主立绘对比', 'Concept Underlay');
    propStudioDlg.querySelector('#propEnableTitle').textContent = tr(
      '启用参数化体型强约束（导出此实时标尺图高权重约束 AI 拆图与 3D 视口）',
      'Enable Parametric Proportion Lock (exports this ruler PNG + exact ratios to AI & 3D)'
    );
    propStudioDlg.querySelector('#propPresetHint').textContent = tr(
      '一键载入基础人设模板（载入后下方全部滑块均可自由实时拖动微调）：',
      'Quick starter archetypes (all sliders below remain 100% freely adjustable):'
    );
    propStudioDlg.querySelector('#propPoseLabel').textContent = tr('标尺手臂姿态：', 'Mannequin Pose:');
    propStudioDlg.querySelector('#propDownloadPngBtn').textContent = tr('⬇ 导出当前比例标尺图 (.png)', '⬇ Save Ruler PNG');
    propStudioDlg.querySelector('#propCancelBtn').textContent = tr('取消', 'Cancel');
    propStudioDlg.querySelector('#propApplyBtn').textContent = tr('💾 应用此体型比例', '💾 Apply Proportions');

    const srcDoc = g.nodes.find(n => n.type === 'source_image')?.data?.image || null;
    const srcUrl = fileUrl(srcDoc);
    if (srcUrl) {
      underlayImg.src = srcUrl;
    } else {
      underlayChk.checked = false;
      underlayImg.hidden = true;
    }

    const rowControls = new Map();

    const syncControlsFromDraft = () => {
      enableChk.checked = Boolean(draft.enabled);
      enableBanner.dataset.disabled = draft.enabled ? '0' : '1';
      sliderList.style.opacity = draft.enabled ? '1' : '0.5';
      for (const [key, {range, num}] of rowControls) {
        range.value = String(draft[key]);
        num.value = String(draft[key]);
      }
      for (const b of pillsWrap.querySelectorAll('button[data-arch]')) {
        b.classList.toggle('active', draft.enabled && draft.archetype === b.dataset.arch);
      }
      for (const pb of propStudioDlg.querySelectorAll('button[data-prop-pose]')) {
        pb.classList.toggle('active', draft.pose === pb.dataset.propPose);
      }
    };

    const redrawLiveChart = () => {
      const useUnderlay = Boolean(srcUrl && underlayChk.checked);
      underlayImg.hidden = !useUnderlay;
      underlayOp.hidden = !useUnderlay;
      underlayImg.style.opacity = underlayOp.value;
      stageBox.dataset.theme = propPreviewTheme;

      drawProportionMannequinToCanvas(cvs, draft, {
        size: 560,
        theme: propPreviewTheme,
        transparentBg: useUnderlay,
        showLabels: true,
      });

      const bodyU = Math.max(0.5, Number((draft.headRatio - 1).toFixed(2)));
      const legPct = Math.round(draft.legRatio * 100);
      metricBar.textContent = draft.enabled
        ? tr(
            `📏 实时参数：${draft.headRatio} 头身（无头身长 ${bodyU}H） · 肩宽 ${draft.shoulderWidth}×头宽 · 腰 ${draft.waistWidth}× · 胯 ${draft.hipWidth}× · 腿占身长 ${legPct}%`,
            `📏 Live: ${draft.headRatio}H (Body ${bodyU}H) · Shld ${draft.shoulderWidth}×HW · Waist ${draft.waistWidth}× · Hip ${draft.hipWidth}× · Legs ${legPct}%`
          )
        : tr('⚪ 当前未启用体型覆盖（AI 将保持原画默认头身与肩胯比例）', '⚪ Parametric override off (keeps source art proportions)');
    };

    // Populate archetype quick pills
    pillsWrap.replaceChildren();
    for (const arch of PROPORTION_ARCHETYPES) {
      if (arch.id === 'keep' || arch.id === 'custom') continue;
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'ng-pill';
      btn.dataset.arch = arch.id;
      btn.textContent = tr(arch.zh.split('（')[0], arch.en);
      btn.onclick = () => {
        draft = createProportionSpecFromArchetype(arch.id);
        draft.enabled = true;
        syncControlsFromDraft();
        redrawLiveChart();
      };
      pillsWrap.append(btn);
    }

    // Populate 10 anatomical sliders
    sliderList.replaceChildren();
    for (const def of PROP_SLIDER_DEFS) {
      const row = document.createElement('label');
      row.className = 'prop-slider-row' + (def.hi ? ' highlight' : '');
      const lbl = document.createElement('span');
      lbl.textContent = tr(def.zh, def.en);
      const range = document.createElement('input');
      range.type = 'range';
      range.min = String(def.min);
      range.max = String(def.max);
      range.step = String(def.step);
      range.value = String(draft[def.key]);

      const num = document.createElement('input');
      num.type = 'number';
      num.min = String(def.min);
      num.max = String(def.max);
      num.step = String(def.step);
      num.value = String(draft[def.key]);

      const onVal = rawVal => {
        const v = Math.max(def.min, Math.min(def.max, Number(Number(rawVal).toFixed(2))));
        if (!Number.isFinite(v)) return;
        draft[def.key] = v;
        draft.enabled = true;
        draft.archetype = 'custom';
        range.value = String(v);
        num.value = String(v);
        enableChk.checked = true;
        enableBanner.dataset.disabled = '0';
        sliderList.style.opacity = '1';
        for (const b of pillsWrap.querySelectorAll('button[data-arch]')) b.classList.remove('active');
        redrawLiveChart();
      };
      range.oninput = ev => onVal(ev.target.value);
      num.onchange = ev => onVal(ev.target.value);

      row.append(lbl, range, num);
      sliderList.append(row);
      rowControls.set(def.key, {range, num});
    }

    enableChk.onchange = () => {
      draft.enabled = enableChk.checked;
      if (draft.enabled && (!draft.archetype || draft.archetype === 'keep')) draft.archetype = 'custom';
      syncControlsFromDraft();
      redrawLiveChart();
    };

    for (const tb of propStudioDlg.querySelectorAll('button[data-prop-theme]')) {
      tb.classList.toggle('active', tb.dataset.propTheme === propPreviewTheme);
      tb.onclick = () => {
        propPreviewTheme = tb.dataset.propTheme;
        for (const x of propStudioDlg.querySelectorAll('button[data-prop-theme]')) {
          x.classList.toggle('active', x === tb);
        }
        redrawLiveChart();
      };
    }

    for (const pb of propStudioDlg.querySelectorAll('button[data-prop-pose]')) {
      pb.onclick = () => {
        draft.pose = pb.dataset.propPose === 'a' ? 'a' : 't';
        draft.enabled = true;
        syncControlsFromDraft();
        redrawLiveChart();
      };
    }

    underlayChk.onchange = () => {
      if (underlayChk.checked && !srcUrl) {
        underlayChk.checked = false;
        hooks.toast(tr('请先在主立绘节点上传角色原画后再开启叠底对比', 'Upload a Source Concept image first to enable underlay'));
        return;
      }
      redrawLiveChart();
    };
    underlayOp.oninput = () => redrawLiveChart();

    propStudioDlg.querySelector('#propDownloadPngBtn').onclick = () => {
      const off = document.createElement('canvas');
      off.width = 1024;
      off.height = 1024;
      drawProportionMannequinToCanvas(off, draft, {size: 1024, theme: 'light', transparentBg: false, showLabels: true});
      off.toBlob(blob => {
        if (blob) hooks.download?.(blob, `MorphoGem_Proportion_${draft.headRatio}H.png`);
      }, 'image/png');
    };

    const closeStudio = () => propStudioDlg.close();
    propStudioDlg.querySelector('#propStudioCloseX').onclick = closeStudio;
    propStudioDlg.querySelector('#propCancelBtn').onclick = closeStudio;
    propStudioDlg.querySelector('#propApplyBtn').onclick = () => {
      pushUndo();
      g.proportionSpec = normalizeProportionSpec(draft);
      ensureGraphProportionSpec(g);
      refreshGlobalRatioSelect();
      hooks.changed();
      render();
      window.dispatchEvent(new CustomEvent('morphogem-ratio-changed', {
        detail: {ratio: g.proportionSpec.enabled ? g.proportionSpec.headRatio : null, spec: g.proportionSpec},
      }));
      closeStudio();
      hooks.toast(
        g.proportionSpec.enabled
          ? tr(`✓ 已应用自定义体型比例：${formatProportionSummary(g.proportionSpec, false)}`, `✓ Applied custom proportions: ${formatProportionSummary(g.proportionSpec, true)}`)
          : tr('✓ 已恢复为保持原画默认比例', '✓ Restored original concept proportions')
      );
    };

    syncControlsFromDraft();
    redrawLiveChart();
    if (!propStudioDlg.open) propStudioDlg.showModal();
  }

  // --- Multi-Color ID Mask Auto-Split & Part Naming Studio ---
  function parseMaskNoteLegend(noteStr) {
    const map = new Map();
    if (!noteStr) return map;
    for (const seg of String(noteStr).split(/[,，;；\n|]+/)) {
      const m = seg.trim().match(/^([^=:：]+)[=:：]\s*(.+)$/);
      if (m) map.set(m[1].trim().toLowerCase(), m[2].trim());
    }
    return map;
  }

  async function openMultiMaskSplitDialog(maskNodeId) {
    const g = currentGraph();
    const maskNode = getNode(g, maskNodeId);
    const maskDoc = maskNode?.data?.image;
    if (!maskNode || !maskDoc) {
      hooks.toast(tr('请先在此 Mask 节点上传多色遮罩图', 'Upload a Mask image onto this node first'));
      return;
    }
    const dec = await decodeSmallImage(maskDoc, 280, {withColorBlocks: true});
    if (!dec?.blocks?.length) {
      hooks.toast(tr('未在遮罩图中检测到有效前景颜色区域', 'No valid foreground color regions detected in mask'));
      return;
    }

    const srcDoc = g.nodes.find(n => n.type === 'source_image')?.data?.image || null;
    const legendMap = parseMaskNoteLegend(maskNode.params?.note || '');

    const rowsState = dec.blocks.map((blk, idx) => {
      const shortZh = blk.colorNameZh.replace(/色$/, '');
      const fromLegend =
        legendMap.get(blk.hex.toLowerCase()) ||
        legendMap.get(blk.colorNameZh.toLowerCase()) ||
        legendMap.get(shortZh) ||
        legendMap.get(blk.colorNameEn.toLowerCase()) ||
        '';
      const partName = fromLegend || tr(blk.suggestedPartNameZh, blk.suggestedPartNameEn);
      const isLowerOrBody = blk.centerY > 0.36 && blk.coveragePct > 6;
      return {
        enabled: true,
        hex: blk.hex,
        coveragePct: blk.coveragePct,
        partName,
        pose: isLowerOrBody ? 't' : 'natural',
        quality: 'high',
      };
    });

    multiMaskDlg.querySelector('#mmSplitTitle').textContent = tr(
      `🪄 多色块 Mask 自动识别与一键建分支（已识别 ${rowsState.length} 个色块）`,
      `🪄 Multi-Color ID Mask Auto-Split (${rowsState.length} Regions Detected)`
    );
    multiMaskDlg.querySelector('#mmSplitDesc').textContent = tr(
      '已自动过滤边缘抗锯齿过渡色并按从上到下顺序提取色块（左侧实时预览该色块对应原画的高亮区域）。确认部件名称后一键生成全套「拆图 + Tripo 3D」分支：',
      'Anti-aliased fringes filtered; regions ordered top-to-bottom with live concept-art highlight previews. Name each part and generate all branches in one click:'
    );
    multiMaskDlg.querySelector('#mmPickExtraBtn').textContent = tr('💧 图上手动吸取补充微小色块…', '💧 Pick Extra Small Color Region...');
    multiMaskDlg.querySelector('#mmReplaceEmptyLbl').textContent = tr(
      '自动清理画布原有的空白未生成拆件节点（推荐）',
      'Clean up unused empty placeholder part nodes on canvas'
    );
    const withPdChk = multiMaskDlg.querySelector('#mmWithPartDesignChk');
    const withPdLbl = multiMaskDlg.querySelector('#mmWithPartDesignLbl');
    if (withPdChk) withPdChk.checked = false;
    if (withPdLbl) {
      withPdLbl.textContent = tr(
        '先插入「拆分件细化」前置节点（两阶段流程：先逐件拆出与细化，满意后再生成正交四视图）',
        'Insert "Part Split & Refine" pre-stage before 4-Views (refine each split part before multi-view)'
      );
    }
    multiMaskDlg.querySelector('#mmCancelBtn').textContent = tr('取消', 'Cancel');

    const listEl = multiMaskDlg.querySelector('#mmRegionList');
    const confirmBtn = multiMaskDlg.querySelector('#mmConfirmGenerateBtn');

    const updateConfirmBtnText = () => {
      const activeCnt = rowsState.filter(r => r.enabled).length;
      confirmBtn.disabled = activeCnt === 0;
      confirmBtn.textContent = tr(
        `✨ 一键生成 ${activeCnt} 组「拆件 + Tripo 建模」分支`,
        `✨ Generate ${activeCnt} Part + Tripo 3D Branches`
      );
    };

    const renderRows = () => {
      listEl.replaceChildren();
      rowsState.forEach((st, idx) => {
        const row = document.createElement('div');
        row.className = 'mm-region-row';
        row.dataset.off = st.enabled ? '0' : '1';

        const chk = document.createElement('input');
        chk.type = 'checkbox';
        chk.checked = st.enabled;
        chk.onchange = () => {
          st.enabled = chk.checked;
          row.dataset.off = st.enabled ? '0' : '1';
          updateConfirmBtnText();
        };

        const cvs = document.createElement('canvas');
        cvs.className = 'mm-region-thumb';
        cvs.width = 96;
        cvs.height = 96;
        void paintLiveMaskHighlightThumb(cvs, srcDoc, maskDoc, 'color', st.hex, 96);

        const swCol = document.createElement('div');
        swCol.style.cssText = 'display:flex;flex-direction:column;gap:3px;align-items:flex-start';
        const cInp = document.createElement('input');
        cInp.type = 'color';
        cInp.value = st.hex;
        cInp.style.cssText = 'width:44px;height:24px;padding:0;border:1px solid #475569;border-radius:5px;background:transparent;cursor:pointer';
        cInp.onchange = () => {
          st.hex = cInp.value;
          hexSpan.textContent = st.hex;
          void paintLiveMaskHighlightThumb(cvs, srcDoc, maskDoc, 'color', st.hex, 96);
        };
        const hexSpan = document.createElement('span');
        hexSpan.style.cssText = 'font-size:10px;color:#94a3b8;font-family:monospace';
        hexSpan.textContent = st.coveragePct ? `${st.hex} (${st.coveragePct}%)` : st.hex;
        swCol.append(cInp, hexSpan);

        const nameInp = document.createElement('input');
        nameInp.type = 'text';
        nameInp.className = 'ng-input';
        nameInp.value = st.partName;
        nameInp.placeholder = tr('输入部件名称，如：双马尾 / 外套 / 百褶裙', 'Part name, e.g. Hair / Coat / Skirt');
        nameInp.oninput = () => { st.partName = nameInp.value; };

        const poseSel = document.createElement('select');
        poseSel.className = 'ng-select';
        poseSel.style.cssText = 'width:100%;font-size:11px;height:28px';
        poseSel.innerHTML = `
          <option value="natural">${tr('自然端正姿态', 'Natural Upright')}</option>
          <option value="t">T-Pose</option>
          <option value="a">A-Pose</option>
        `;
        poseSel.value = st.pose;
        poseSel.onchange = () => { st.pose = poseSel.value; };

        const qSel = document.createElement('select');
        qSel.className = 'ng-select';
        qSel.style.cssText = 'width:100%;font-size:11px;height:28px';
        qSel.innerHTML = `
          <option value="high">${tr('HD 高精百万面', 'HD High-Poly')}</option>
          <option value="smart">${tr('Smart 智能低模+UV', 'Smart Quad + UV')}</option>
        `;
        qSel.value = st.quality;
        qSel.onchange = () => { st.quality = qSel.value; };

        row.append(chk, cvs, swCol, nameInp, poseSel, qSel);
        listEl.append(row);
      });
      updateConfirmBtnText();
    };

    multiMaskDlg.querySelector('#mmPickExtraBtn').onclick = () => {
      openMaskColorPicker(fileUrl(maskDoc), pickedHex => {
        const [r, g2, b] = hexToRgb(pickedHex);
        const cname = friendlyColorName(r, g2, b, isEn());
        rowsState.push({
          enabled: true,
          hex: pickedHex,
          coveragePct: 0,
          partName: tr(`${cname}补充部件 ${rowsState.length + 1}`, `${cname} Extra Part ${rowsState.length + 1}`),
          pose: 'natural',
          quality: 'high',
        });
        renderRows();
      });
    };

    const closeMm = () => multiMaskDlg.close();
    multiMaskDlg.querySelector('#mmSplitCloseX').onclick = closeMm;
    multiMaskDlg.querySelector('#mmCancelBtn').onclick = closeMm;

    confirmBtn.onclick = async () => {
      const chosen = rowsState.filter(r => r.enabled);
      if (!chosen.length) return;
      const cleanEmpty = Boolean(multiMaskDlg.querySelector('#mmReplaceEmptyChk')?.checked);
      const withPartDesign = Boolean(multiMaskDlg.querySelector('#mmWithPartDesignChk')?.checked);

      pushUndo();
      const {project: curP, files: curF} = hooks.get();
      const p = structuredClone(curP);
      const f = new Map(curF);
      const pg = ensureNodeGraph(p);

      if (cleanEmpty) {
        const emptyDesignIds = pg.nodes
          .filter(n => n.type === 'part_design' && !isNodeLocked(n.id) && !n.data?.image?.sha256)
          .map(n => n.id);
        for (const did of emptyDesignIds) {
          removeNode(pg, p, did);
        }
        const emptyPartIds = pg.nodes
          .filter(n => n.type === 'part_views' && !isNodeLocked(n.id) && !Object.values(n.data?.views || {}).some(Boolean))
          .map(n => n.id);
        for (const pid of emptyPartIds) {
          const downMeshes = pg.edges
            .filter(e => e.fromNode === pid && e.fromPort === 'views')
            .map(e => getNode(pg, e.toNode))
            .filter(mn => mn && mn.type === 'tripo_mesh' && !isNodeLocked(mn.id) && !(mn.data?.candidates?.length));
          for (const mn of downMeshes) removeNode(pg, p, mn.id);
          removeNode(pg, p, pid);
        }
      }

      const srcN = pg.nodes.find(n => n.type === 'source_image');
      const mskN = getNode(pg, maskNodeId);
      const styN = pg.nodes.find(n => n.type === 'style_ref');
      const asmN = pg.nodes.find(n => n.type === 'assembly_export');

      const existingPartYs = pg.nodes.filter(n => n.type === 'part_views' || n.type === 'part_design').map(n => n.y);
      const startY = existingPartYs.length ? Math.max(...existingPartYs) + 320 : 60;
      const rowGap = withPartDesign ? 340 : 295;

      chosen.forEach((item, i) => {
        const pName = (item.partName || '').trim() || `Mask部件 ${i + 1}`;
        const y = startY + i * rowGap;
        const isSmart = item.quality === 'smart';
        if (withPartDesign) {
          const pd = createNode('part_design', 400, y, {
            partName: pName,
            surfaceType: isSmart ? 'hard_surface' : 'general',
            splitHint: tr(
              `严格仅拆出多色 Mask 中 ${item.hex} 色块覆盖的独立部件，去除外围遮挡并补全轮廓结构`,
              `Strictly isolate ONLY the component marked by color ${item.hex} in the ID Mask and reconstruct occluded edges`
            ),
            resolution: 1024,
            maskMode: 'color',
            maskColor: item.hex,
          });
          const pv = createNode('part_views', 780, y, {
            partName: pName,
            promptHint: isSmart
              ? tr('严格锁定上游细化硬表面设计图的全部倒角与结构细节，生成正/左/右/背/顶/底正交六视图', 'Lock 100% to the upstream refined hard-surface master across all 6 orthographic views')
              : tr('严格锁定上游细化部件设计图的全部结构与表面细节，生成正交无透视四视图', 'Lock 100% to the upstream refined part design master across all 4 orthographic views'),
            pose: item.pose || 'natural',
            viewCount: isSmart ? 6 : 4,
            resolution: 1024,
          });
          const tm = createNode('tripo_mesh', 1160, y, {
            title: `Tripo · ${pName}`,
            quality: isSmart ? 'smart' : 'high',
            aiModel: isSmart ? 'P2.0' : 'H3.5',
            smartUv: true,
            autoRetexture: true,
            polyFaces: isSmart ? 20000 : 2000000,
            textureSize: 4096,
            removeLighting: !isSmart,
          });
          pg.nodes.push(pd, pv, tm);
          if (srcN) try { connectPorts(pg, srcN.id, 'image', pd.id, 'source'); } catch {}
          if (mskN) try { connectPorts(pg, mskN.id, 'mask', pd.id, 'mask'); } catch {}
          if (styN) {
            try { connectPorts(pg, styN.id, 'style', pd.id, 'style'); } catch {}
            try { connectPorts(pg, styN.id, 'style', pv.id, 'style'); } catch {}
          }
          try { connectPorts(pg, pd.id, 'image', pv.id, 'source'); } catch {}
          try { connectPorts(pg, pv.id, 'views', tm.id, 'views'); } catch {}
          if (asmN) {
            asmN.x = Math.max(asmN.x, 1540);
            try { connectPorts(pg, tm.id, 'mesh', asmN.id, 'meshes'); } catch {}
          }
        } else {
          const pv = createNode('part_views', 430, y, {
            partName: pName,
            promptHint: tr(
              `严格仅提取多色 Mask 中 ${item.hex} 色块覆盖的独立部件，去除外围其余部位遮挡并补全背面闭环结构`,
              `Strictly extract ONLY the component marked by color ${item.hex} in the ID Mask and reconstruct occluded back surfaces`
            ),
            pose: item.pose || 'natural',
            resolution: 1024,
            maskMode: 'color',
            maskColor: item.hex,
          });
          const tm = createNode('tripo_mesh', 810, y, {
            title: `Tripo · ${pName}`,
            quality: isSmart ? 'smart' : 'high',
            aiModel: isSmart ? 'P2.0' : 'H3.5',
            smartUv: true,
            autoRetexture: true,
            polyFaces: isSmart ? 20000 : 2000000,
            textureSize: 4096,
            removeLighting: true,
          });
          pg.nodes.push(pv, tm);
          if (srcN) try { connectPorts(pg, srcN.id, 'image', pv.id, 'source'); } catch {}
          if (mskN) try { connectPorts(pg, mskN.id, 'mask', pv.id, 'mask'); } catch {}
          if (styN) try { connectPorts(pg, styN.id, 'style', pv.id, 'style'); } catch {}
          try { connectPorts(pg, pv.id, 'views', tm.id, 'views'); } catch {}
          if (asmN) try { connectPorts(pg, tm.id, 'mesh', asmN.id, 'meshes'); } catch {}
        }
      });

      // Position balance_views nicely below all part_views & center assembly_export, with zero overlaps
      autoLayoutNodeGraph(pg, {compact: Boolean(pg.compactPreviewMode)});

      // Also record helpful legend summary into maskNode.params.note if empty
      if (mskN && !(mskN.params?.note || '').trim().includes('=')) {
        mskN.params.note = chosen.map(c => `${c.hex}=${(c.partName || '').trim()}`).join(', ');
      }

      validateProject(p);
      await hooks.commit(p, f);
      closeMm();
      render();
      fitCanvas(false);
      hooks.toast(
        withPartDesign
          ? tr(
              `✓ 已按多色 Mask 生成 ${chosen.length} 组「拆分细化 → 四视图 → 3D」两阶段分支！`,
              `✓ Auto-generated ${chosen.length} staged Part Split & Refine → 4-Views → 3D branches!`
            )
          : tr(
              `✓ 已按多色 Mask 自动生成 ${chosen.length} 组彩色连线拆件 + Tripo 建模分支！`,
              `✓ Auto-generated ${chosen.length} color-coded Mask split + Tripo 3D branches!`
            )
      );
    };

    renderRows();
    if (!multiMaskDlg.open) multiMaskDlg.showModal();
  }

  function openDesignPreview(nodeId) {
    const g = currentGraph();
    const node = getNode(g, nodeId);
    if (!node || node.type !== 'part_design' || !node.data?.image?.path) return;
    designPreviewDlg.dataset.nodeId = node.id;
    const locked = isNodeLocked(node.id);
    const titleEl = designPreviewDlg.querySelector('#ngDesignPrevTitle');
    const imgEl = designPreviewDlg.querySelector('#ngDesignPrevImg');
    const revBar = designPreviewDlg.querySelector('#ngDesignPrevRevBar');
    const metaEl = designPreviewDlg.querySelector('#ngDesignPrevMeta');
    const upBtn = designPreviewDlg.querySelector('#ngDesignPrevUploadBtn');
    const dlBtn = designPreviewDlg.querySelector('#ngDesignPrevDownloadBtn');

    const doc = node.data.image;
    const url = fileUrl(doc);
    if (titleEl) titleEl.textContent = tr(`🔍 拆分件母版设计图 · ${node.params?.partName || node.id}`, `🔍 Part Design Master · ${node.params?.partName || node.id}`);
    if (imgEl) imgEl.src = url;
    if (metaEl) metaEl.textContent = doc?.width ? `${doc.width}×${doc.height} px · ${doc.filename || ''}` : (doc?.filename || '');

    if (revBar) {
      revBar.replaceChildren();
      const revs = Array.isArray(node.data?.revisions) ? node.data.revisions : [];
      for (const rev of revs) {
        const b = document.createElement('button');
        b.type = 'button';
        b.className = 'ng-pill' + (rev.id === node.data.selectedRevisionId ? ' active' : '');
        b.textContent = rev.label || 'v1';
        b.title = rev.note || '';
        b.disabled = locked;
        b.onclick = () => {
          if (isNodeLocked(node.id)) return;
          node.data.selectedRevisionId = rev.id;
          node.data.image = {
            path: rev.path,
            sha256: rev.sha256,
            filename: rev.filename,
            mime: rev.mime,
            width: rev.width,
            height: rev.height,
          };
          hooks.changed();
          render();
          openDesignPreview(node.id);
        };
        revBar.append(b);
      }
    }
    if (upBtn) {
      upBtn.hidden = locked;
      upBtn.onclick = () => {
        pendingUploadTarget = {nodeId: node.id, viewKey: null};
        hiddenImgPicker.click();
      };
    }
    if (dlBtn) {
      dlBtn.onclick = () => {
        const bytes = hooks.get().files.get(doc.path);
        if (!bytes) return;
        const ext = extFromDocPath(doc.path, doc.mime);
        const safePart = sanitizeZipSeg(node.params?.partName || node.id, 'part_design');
        hooks.download?.(new Blob([bytes], {type: doc.mime || 'image/png'}), `${safePart}_design.${ext}`);
      };
    }
    if (!designPreviewDlg.open) designPreviewDlg.showModal();
  }

  function spawnDownstreamViewsFromDesign(designNodeId) {
    const g = currentGraph();
    const pd = getNode(g, designNodeId);
    if (!pd || pd.type !== 'part_design') return;
    pushUndo();
    const existingDown = outgoingEdges(g, pd.id, 'image')
      .map(e => getNode(g, e.toNode))
      .filter(n => n?.type === 'part_views');
    const offsetY = existingDown.length * 640;
    const isHard = pd.params?.surfaceType === 'hard_surface';
    const partName = pd.params?.partName || '新拆分部件';

    const pv = createNode('part_views', pd.x + 392, pd.y + offsetY, {
      partName,
      promptHint: isHard
        ? tr('严格锁定上游细化硬表面母版的全部倒角、分缝与机械结构，生成正/左/右/背/顶/底正交六视图', 'Lock 100% to upstream hard-surface refined master across all 6 orthographic views')
        : tr('严格锁定上游细化部件设计图的全部轮廓与表面细节，生成正交无透视四视图', 'Lock 100% to upstream refined part design master across all 4 orthographic views'),
      pose: 'natural',
      viewCount: isHard ? 6 : 4,
      resolution: pd.params?.resolution === 2048 ? 2048 : 1024,
    });
    const tm = createNode('tripo_mesh', pv.x + 380, pv.y, {
      title: `Tripo · ${partName}`,
      quality: isHard ? 'smart' : 'high',
      aiModel: isHard ? 'P2.0' : 'H3.5',
      smartTopology: 'quad',
      smartUv: true,
      autoRetexture: true,
      polyFaces: isHard ? 20000 : 2000000,
      textureSize: 4096,
      removeLighting: !isHard,
    });
    g.nodes.push(pv, tm);
    try { connectPorts(g, pd.id, 'image', pv.id, 'source'); } catch {}
    const sty = g.nodes.find(n => n.type === 'style_ref');
    if (sty) try { connectPorts(g, sty.id, 'style', pv.id, 'style'); } catch {}
    try { connectPorts(g, pv.id, 'views', tm.id, 'views'); } catch {}
    const asm = g.nodes.find(n => n.type === 'assembly_export');
    if (asm) {
      asm.x = Math.max(asm.x, tm.x + 380);
      try { connectPorts(g, tm.id, 'mesh', asm.id, 'meshes'); } catch {}
    }
    setSingleSelection(pv.id);
    resolveNodeOverlaps(g, {compact: Boolean(g.compactPreviewMode)});
    hooks.changed();
    render();
    hooks.toast(tr(`✓ 已派生下游正交四视图 + 3D 建模节点「${partName}」`, `✓ Spawned downstream 4-Views + 3D node "${partName}"`));
  }

  function spliceUpstreamPartDesign(partViewsNodeId) {
    const g = currentGraph();
    const pv = getNode(g, partViewsNodeId);
    if (!pv || pv.type !== 'part_views' || isNodeLocked(pv.id)) return;
    const srcEdge = incomingEdges(g, pv.id, 'source')[0];
    const srcNode = srcEdge ? getNode(g, srcEdge.fromNode) : null;
    if (!srcNode || srcNode.type === 'part_design') return;

    pushUndo();
    const maskEdge = incomingEdges(g, pv.id, 'mask')[0];
    const styleEdge = incomingEdges(g, pv.id, 'style')[0];

    const pdX = Math.max(srcNode.x + 330, pv.x);
    const pdY = pv.y;
    const shiftX = Math.max(0, (pdX + 380) - pv.x);

    if (shiftX > 0) {
      const toShift = new Set([pv.id]);
      const queue = [pv.id];
      while (queue.length) {
        const curId = queue.shift();
        for (const oe of outgoingEdges(g, curId)) {
          const dn = getNode(g, oe.toNode);
          if (dn && dn.type !== 'assembly_export' && !toShift.has(dn.id)) {
            toShift.add(dn.id);
            queue.push(dn.id);
          }
        }
      }
      for (const sid of toShift) {
        const sn = getNode(g, sid);
        if (sn) sn.x += shiftX;
      }
      const asm = g.nodes.find(n => n.type === 'assembly_export');
      if (asm) {
        const maxRight = Math.max(...g.nodes.filter(n => n.id !== asm.id).map(n => n.x));
        asm.x = Math.max(asm.x, maxRight + 380);
      }
    }

    const nameLower = `${pv.params?.partName || ''} ${pv.params?.promptHint || ''}`.toLowerCase();
    const guessedSurface = /剑|刀|枪|弓|杖|盾|甲|机甲|机械|武器|硬表面|道具|weapon|armor|mecha|hard|sword|gun|prop/.test(nameLower)
      ? 'hard_surface'
      : 'general';

    const pd = createNode('part_design', pdX, pdY, {
      partName: pv.params?.partName || '新拆分部件',
      surfaceType: guessedSurface,
      splitHint: pv.params?.promptHint || '',
      resolution: pv.params?.resolution === 2048 ? 2048 : 1024,
      maskMode: pv.params?.maskMode || 'auto',
      maskColor: pv.params?.maskColor || '#ff2d55',
      maskNote: pv.params?.maskNote || '',
    });
    if (pv.data?.maskImage) {
      pd.data.maskImage = structuredClone(pv.data.maskImage);
      pv.data.maskImage = null;
    }
    g.nodes.push(pd);

    if (srcEdge) disconnectEdge(g, srcEdge.id);
    try { connectPorts(g, srcNode.id, srcEdge.fromPort, pd.id, 'source'); } catch {}
    try { connectPorts(g, pd.id, 'image', pv.id, 'source'); } catch {}

    if (maskEdge) {
      const mFrom = maskEdge.fromNode;
      const mPort = maskEdge.fromPort;
      disconnectEdge(g, maskEdge.id);
      try { connectPorts(g, mFrom, mPort, pd.id, 'mask'); } catch {}
    }
    if (styleEdge) {
      try { connectPorts(g, styleEdge.fromNode, styleEdge.fromPort, pd.id, 'style'); } catch {}
    }

    setSingleSelection(pd.id);
    resolveNodeOverlaps(g, {compact: Boolean(g.compactPreviewMode)});
    hooks.changed();
    render();
    hooks.toast(tr(`✓ 已在「${pd.params.partName}」上游插入「拆分件与设计细化」前置节点！`, `✓ Spliced upstream Part Split & Refine node for "${pd.params.partName}"!`));
  }

  function buildPartMaskBox(g, node) {
    const srcEdgeForMask = incomingEdges(g, node.id).find(e => e.toPort === 'source');
    const srcDocForMask = srcEdgeForMask ? getNode(g, srcEdgeForMask.fromNode)?.data?.image : null;
    const maskEdge = incomingEdges(g, node.id).find(e => e.toPort === 'mask');
    const maskSrcNode = maskEdge ? getNode(g, maskEdge.fromNode) : null;
    const activeMaskDoc = maskSrcNode?.data?.image || node.data?.maskImage || null;
    const activeMaskUrl = fileUrl(activeMaskDoc);

    const maskBox = document.createElement('div');
    maskBox.className = 'ng-mask-box' + (activeMaskDoc ? ' active' : '');
    if (activeMaskDoc && node.params?.maskMode === 'color' && /^#[0-9a-fA-F]{6}$/.test(node.params?.maskColor || '')) {
      maskBox.style.borderColor = node.params.maskColor;
    }
    const maskHead = document.createElement('div');
    maskHead.className = 'ng-mask-row';

    let thumbEl;
    if (activeMaskDoc) {
      const liveCvs = document.createElement('canvas');
      liveCvs.className = 'ng-mask-live-thumb';
      liveCvs.width = 72;
      liveCvs.height = 72;
      liveCvs.title = tr('实时预览：主立绘压暗 + 仅高亮当前节点负责的遮罩区域', 'Live isolated highlight preview for this node');
      void paintLiveMaskHighlightThumb(
        liveCvs,
        srcDocForMask,
        activeMaskDoc,
        node.params?.maskMode || 'auto',
        node.params?.maskColor || '#ff3b30',
        72
      );
      thumbEl = liveCvs;
    } else {
      const thumb = document.createElement('div');
      thumb.className = 'ng-mask-thumb';
      thumb.textContent = '🎭';
      thumbEl = thumb;
    }

    const metaCol = document.createElement('div');
    metaCol.style.cssText = 'flex:1;min-width:0;display:flex;flex-direction:column;gap:2px';
    const mTitle = document.createElement('span');
    mTitle.style.cssText = 'font-size:11px;font-weight:700;color:#fda4af';
    mTitle.textContent = maskSrcNode
      ? (node.params?.maskMode === 'color'
          ? tr(`🎭 多色分区 · ${node.params.maskColor || ''}`, `🎭 Color Mask · ${node.params.maskColor || ''}`)
          : tr('🎭 已连入上游 Mask 遮罩图', '🎭 Linked Upstream Mask'))
      : node.data?.maskImage
        ? tr('🎭 已挂载本节点专属 Mask 图', '🎭 Inline Part Mask Attached')
        : tr('🎭 Mask 遮罩拆件（可选 · 点击或拖入）', '🎭 Part Mask (Optional · Click/Drop)');
    const mSub = document.createElement('span');
    mSub.style.cssText = 'font-size:10px;color:#94a3b8;overflow:hidden;text-overflow:ellipsis;white-space:nowrap';
    mSub.textContent = activeMaskDoc
      ? tr('左侧已实时预览本节点扣出的高亮部位', 'Live target-part highlight preview active')
      : tr('提供黑白遮罩或多色 ID 图，自动合成高亮边界引导拆件', 'Upload B/W, alpha, or ID mask for exact boundary split');
    metaCol.append(mTitle, mSub);
    maskHead.append(thumbEl, metaCol);

    if (!maskSrcNode && node.data?.maskImage && !isNodeLocked(node.id)) {
      const clrBtn = document.createElement('button');
      clrBtn.type = 'button';
      clrBtn.className = 'ng-btn danger';
      clrBtn.style.cssText = 'height:22px;padding:0 6px;font-size:10.5px';
      clrBtn.title = tr('移除本节点内嵌 Mask', 'Remove inline mask');
      clrBtn.textContent = '✕';
      clrBtn.onclick = async ev => {
        ev.stopPropagation();
        const {project: curP, files: curF} = hooks.get();
        const p = structuredClone(curP);
        const f = new Map(curF);
        const gn = getNode(ensureNodeGraph(p), node.id);
        if (gn?.data) gn.data.maskImage = null;
        pruneUnusedGraphDocuments(p, f);
        await hooks.commit(p, f);
        render();
      };
      maskHead.append(clrBtn);
    }

    if (!maskSrcNode) {
      maskHead.style.cursor = 'pointer';
      maskHead.onclick = () => {
        if (isNodeLocked(node.id)) return;
        pendingUploadTarget = {nodeId: node.id, viewKey: '__mask__'};
        hiddenImgPicker.click();
      };
      maskBox.ondragover = ev => { ev.preventDefault(); maskBox.style.borderColor = '#fb7185'; };
      maskBox.ondragleave = () => { maskBox.style.borderColor = ''; };
      maskBox.ondrop = ev => {
        ev.preventDefault();
        maskBox.style.borderColor = '';
        const file = ev.dataTransfer?.files?.[0];
        if (file) void handleImageUpload(file, node.id, '__mask__');
      };
    }
    maskBox.append(maskHead);

    if (activeMaskDoc || maskSrcNode) {
      const modeRow = document.createElement('div');
      modeRow.className = 'ng-mask-row';
      const modeSel = document.createElement('select');
      modeSel.style.cssText = 'flex:1;height:24px;font-size:11px;background:#0d1322;color:#f1f5f9;border:1px solid #3f283d;border-radius:5px;padding:0 6px';
      const modes = [
        ['auto', tr('自动识别遮罩前景 (黑白/透明/涂色)', 'Auto Detect Mask Region')],
        ['white', tr('白色区域 = 当前拆出部件', 'White Pixels = Target Part')],
        ['alpha', tr('不透明区域 (Alpha) = 当前拆出部件', 'Opaque Alpha = Target Part')],
        ['color', tr('多色 ID Mask · 指定颜色分区', 'Multi-Color ID Mask · Pick Color')],
      ];
      for (const [mv, ml] of modes) {
        const o = document.createElement('option');
        o.value = mv;
        o.textContent = ml;
        modeSel.append(o);
      }
      modeSel.value = node.params?.maskMode || 'auto';
      modeSel.onchange = () => {
        node.params.maskMode = modeSel.value;
        hooks.changed();
        render();
      };
      modeRow.append(modeSel);

      if ((node.params?.maskMode || 'auto') === 'color') {
        const colInp = document.createElement('input');
        colInp.type = 'color';
        colInp.value = /^#[0-9a-fA-F]{6}$/.test(node.params?.maskColor || '') ? node.params.maskColor : '#ff3b30';
        colInp.style.cssText = 'width:26px;height:24px;padding:0;border:1px solid #fb7185;border-radius:4px;background:transparent;cursor:pointer';
        colInp.onchange = () => {
          node.params.maskColor = colInp.value;
          hooks.changed();
          render();
        };
        const pickBtn = document.createElement('button');
        pickBtn.type = 'button';
        pickBtn.className = 'ng-btn';
        pickBtn.style.cssText = 'height:24px;padding:0 6px;font-size:10.5px';
        pickBtn.title = tr('在 Mask 图上点击吸取目标颜色', 'Sample color directly from Mask image');
        pickBtn.textContent = tr('💧吸色', '💧Pick');
        pickBtn.onclick = () => {
          openMaskColorPicker(activeMaskUrl, hex => {
            node.params.maskColor = hex;
            hooks.changed();
            render();
          });
        };
        modeRow.append(colInp, pickBtn);
      }
      maskBox.append(modeRow);
    }
    return maskBox;
  }

  function createNodeExportRow(targetNodeId) {
    const row = document.createElement('div');
    row.className = 'ng-node-export-row';
    row.dataset.compactKeep = '1';
    for (const [text, fmts, cls] of [
      ['⬇ FBX', ['fbx'], 'subtle'],
      ['⬇ GLB', ['glb'], 'subtle'],
      ['⬇ FBX+GLB', ['fbx', 'glb'], 'emerald'],
    ]) {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = `ng-btn ${cls} ng-export-node-mesh-btn`;
      btn.dataset.allowWhenLocked = '1';
      btn.textContent = text;
      btn.title = tr(`直接导出当前节点模型 (${fmts.join('+').toUpperCase()}，未达标也可导出)`, `Export this node model (${fmts.join('+').toUpperCase()}, works even if unpassed)`);
      btn.onclick = ev => {
        ev.stopPropagation();
        void hooks.exportNodeCandidate?.({nodeId: targetNodeId, formats: fmts});
      };
      row.append(btn);
    }
    return row;
  }

  function buildNodeBody(g, node) {
    const body = document.createElement('div');
    body.className = 'ng-body';
    if (node.type === 'proportion_guide') {
      const ps = ensureGraphProportionSpec(g);
      const miniCard = document.createElement('div');
      miniCard.className = 'ng-prop-mini-card';
      miniCard.dataset.compactKeep = '1';
      miniCard.title = tr('点击打开可视化体型比例设计器', 'Click to open Body Proportion Designer');

      const miniCvs = document.createElement('canvas');
      miniCvs.className = 'ng-prop-mini-canvas';
      miniCvs.width = 136;
      miniCvs.height = 136;
      drawProportionMannequinToCanvas(miniCvs, ps, {size: 136, theme: 'light', showLabels: false});

      const infoCol = document.createElement('div');
      infoCol.style.cssText = 'display:flex;flex-direction:column;gap:4px;min-width:0;flex:1';
      const statusTitle = document.createElement('strong');
      statusTitle.style.cssText = 'font-size:12px;color:#f0fdfa';
      statusTitle.textContent = ps.enabled
        ? tr(`${ps.headRatio} 头身 · 已启用`, `${ps.headRatio}H · Active`)
        : tr('保持原画比例（默认）', 'Keep Source Ratio (Default)');
      const subText = document.createElement('span');
      subText.style.cssText = 'font-size:10.5px;color:#94a3b8;line-height:1.35';
      subText.textContent = ps.enabled
        ? formatProportionSummary(ps, isEn())
        : tr('人物可切换头身比约束视图；非人形道具/载具/建筑自动跳过', 'Enable for humanoid ratio guidance; auto-skipped for props/vehicles/buildings');
      infoCol.append(statusTitle, subText);
      miniCard.append(miniCvs, infoCol);
      miniCard.onclick = ev => {
        ev.stopPropagation();
        openProportionStudio({autoEnableIfOff: true});
      };
      body.append(miniCard);

      const archField = document.createElement('label');
      archField.className = 'ng-field';
      archField.innerHTML = `<span>${tr('快速体型预设', 'Proportion Preset')}</span>`;
      const archSel = document.createElement('select');
      archSel.className = 'ng-select';
      archSel.style.width = '100%';
      for (const preset of PROPORTION_ARCHETYPES) {
        const opt = document.createElement('option');
        opt.value = preset.id;
        opt.textContent = tr(preset.zh, preset.en);
        archSel.append(opt);
      }
      archSel.value = ps.enabled ? (PROPORTION_ARCHETYPES.some(a => a.id === ps.archetype) ? ps.archetype : 'custom') : 'keep';
      archSel.onchange = ev => {
        ev.stopPropagation();
        const val = archSel.value;
        if (val === 'custom') {
          openProportionStudio({autoEnableIfOff: true});
          return;
        }
        pushUndo();
        g.proportionSpec = createProportionSpecFromArchetype(val);
        ensureGraphProportionSpec(g);
        hooks.changed();
        window.dispatchEvent(new CustomEvent('morphogem-ratio-changed', {
          detail: {ratio: g.proportionSpec.enabled ? g.proportionSpec.headRatio : null, spec: g.proportionSpec},
        }));
        render();
      };
      archField.append(archSel);
      body.append(archField);

      const editBtn = document.createElement('button');
      editBtn.type = 'button';
      editBtn.className = 'ng-btn cyan';
      editBtn.dataset.compactKeep = '1';
      editBtn.style.justifyContent = 'center';
      editBtn.textContent = tr('🧍 展开精调头身比与肩腰胯…', '🧍 Customize Head/Body Proportions...');
      editBtn.onclick = ev => {
        ev.stopPropagation();
        openProportionStudio({autoEnableIfOff: true});
      };
      body.append(editBtn);
      return body;
    }

    if (node.type === 'agent_settings') {
      body.append(settingsCard(g,node,{
        busy:Boolean(hooks.session?.()?.isRequestingViews?.()), toast:hooks.toast,
        change(settings) {
          pushUndo();
          if (!('topology' in settings)) delete node.params.topology;
          Object.assign(node.params,settings);
          hooks.changed();
          updateStatusesOnly();
        },
        preview:({nodeId,candidate})=>partModelPreview.open(nodeId,{candidateId:candidate.id,defaultShading:'textured'}),
        generate: candidate=>hooks.generateLowPoly(candidate),
      }));
      return body;
    }

    if (node.type === 'source_image' || node.type === 'mask_ref' || node.type === 'style_ref' || node.type === 'ratio_ref') {
      const drop = document.createElement('div');
      drop.className = 'ng-img-drop';
      drop.dataset.compactKeep = '1';
      const u = fileUrl(node.data?.image);
      if (u) {
        const img = document.createElement('img');
        img.src = u;
        img.alt = node.data.image.filename || '';
        img.decoding = 'async';
        drop.append(img);
        zoomShortcut(drop, () => openImageZoom([{url: u, label: img.alt || node.id}]));
      } else {
        const hint = document.createElement('div');
        hint.className = 'ng-drop-hint';
        hint.textContent = node.type === 'source_image'
          ? '点击或拖入主角色 / 物件原画'
          : node.type === 'mask_ref'
            ? '点击或拖入 Mask 分区遮罩图（支持黑白遮罩 / 涂鸦 / 多色 ID 图）'
            : node.type === 'style_ref'
              ? '点击或拖入画风参考图（不连则用原画画风）'
              : '点击或拖入头身比参考图（旧版兼容，推荐使用顶部参数化头身比）';
        drop.append(hint);
      }
      drop.onclick = () => {
        pendingUploadTarget = {nodeId: node.id, viewKey: null};
        hiddenImgPicker.click();
      };
      drop.ondragover = e => { e.preventDefault(); drop.style.borderColor = node.type === 'mask_ref' ? '#f43f5e' : '#60a5fa'; };
      drop.ondragleave = () => { drop.style.borderColor = ''; };
      drop.ondrop = e => {
        e.preventDefault();
        drop.style.borderColor = '';
        const file = e.dataTransfer?.files?.[0];
        if (file) void handleImageUpload(file, node.id, null);
      };
      body.append(drop);

      if (node.type !== 'source_image') {
        const noteField = document.createElement('label');
        noteField.className = 'ng-field';
        noteField.innerHTML = `<span>${node.type === 'mask_ref' ? 'Mask 颜色分区说明（可选）' : '参考要求说明'}</span>`;
        const inp = document.createElement('input');
        inp.className = 'ng-input';
        inp.value = node.params?.note || '';
        inp.placeholder = node.type === 'mask_ref'
          ? '例如：红=外套，蓝=长裙，绿=披肩饰品'
          : '例如：偏二次元赛璐璐上色';
        inp.onchange = () => {
          node.params.note = inp.value.trim();
          hooks.changed();
          updateStatusesOnly();
        };
        noteField.append(inp);
        body.append(noteField);
      }

      if (node.type === 'mask_ref' && node.data?.image) {
        const swatchWrap = document.createElement('div');
        swatchWrap.className = 'ng-mask-swatches';
        swatchWrap.textContent = tr('正在扫描色块分区…', 'Scanning color regions…');

        const splitBtn = document.createElement('button');
        splitBtn.type = 'button';
        splitBtn.className = 'ng-btn primary';
        splitBtn.dataset.compactKeep = '1';
        splitBtn.style.justifyContent = 'center';
        splitBtn.textContent = tr('🪄 按色块一键生成拆件分支…', '🪄 Auto-Split Color Regions...');
        splitBtn.onclick = () => void openMultiMaskSplitDialog(node.id);

        body.append(swatchWrap, splitBtn);

        void decodeSmallImage(node.data.image, 260, {withColorBlocks: true}).then(dec => {
          if (!swatchWrap.isConnected) return;
          const blocks = dec?.blocks || [];
          swatchWrap.replaceChildren();
          if (!blocks.length) {
            swatchWrap.textContent = tr('未检测到前景遮罩色块', 'No foreground mask regions detected');
            return;
          }
          for (const blk of blocks) {
            const chip = document.createElement('span');
            chip.className = 'ng-mask-chip';
            chip.title = `${blk.hex} · ${blk.coveragePct}%`;
            chip.innerHTML = `<span class="ng-mask-chip-dot" style="background:${blk.hex}"></span>${tr(blk.colorNameZh, blk.colorNameEn)} ${blk.coveragePct}%`;
            swatchWrap.append(chip);
          }
          splitBtn.textContent = tr(
            `🪄 按 ${blocks.length} 个色块一键生成拆件分支`,
            `🪄 Auto-Generate ${blocks.length} Color Branches`
          );
        });
      }
      return body;
    }

    if (node.type === 'auto_split') {
      const stratRow = document.createElement('div');
      stratRow.className = 'ng-row2';
      const stratField = document.createElement('label');
      stratField.className = 'ng-field';
      stratField.innerHTML = `<span>${tr('拆件策略', 'Split Strategy')}</span><select>
        <option value="auto">${tr('智能识别拆件', 'Auto Detect')}</option>
        <option value="hard_surface_bom">${tr('硬表面/机械 BOM', 'Hard-Surface BOM')}</option>
        <option value="character_parts">${tr('角色装备拆件', 'Character Parts')}</option>
      </select>`;
      const stratSel = stratField.querySelector('select');
      stratSel.value = node.params?.splitStrategy || 'auto';
      stratSel.onchange = () => {
        node.params.splitStrategy = stratSel.value;
        hooks.changed();
        updateStatusesOnly();
      };

      const viewsField = document.createElement('label');
      viewsField.className = 'ng-field';
      viewsField.innerHTML = `<span>${tr('默认下游视图', 'Default Views')}</span><select>
        <option value="6">${tr('正交六视图 (推荐)', '6-View Ortho')}</option>
        <option value="4">${tr('正交四视图', '4-View Ortho')}</option>
      </select>`;
      const viewsSel = viewsField.querySelector('select');
      viewsSel.value = String(Number(node.params?.defaultViews) === 4 ? 4 : 6);
      viewsSel.onchange = () => {
        node.params.defaultViews = Number(viewsSel.value);
        hooks.changed();
        updateStatusesOnly();
      };
      stratRow.append(stratField, viewsField);
      body.append(stratRow);

      const numRow = document.createElement('div');
      numRow.className = 'ng-row2';
      const maxField = document.createElement('label');
      maxField.className = 'ng-field';
      maxField.innerHTML = `<span>${tr('最大拆件数', 'Max Parts')}</span>`;
      const maxInp = document.createElement('input');
      maxInp.type = 'number';
      maxInp.className = 'ng-input';
      maxInp.min = '1';
      maxInp.max = '24';
      maxInp.value = String(node.params?.maxParts || 8);
      maxInp.onchange = () => {
        node.params.maxParts = Math.max(1, Math.min(24, Math.round(Number(maxInp.value) || 8)));
        maxInp.value = String(node.params.maxParts);
        hooks.changed();
      };
      maxField.append(maxInp);

      const scoreField = document.createElement('label');
      scoreField.className = 'ng-field';
      scoreField.innerHTML = `<span>${tr('建模打分阈值 (%)', '3D Target Score (%)')}</span>`;
      const scoreInp = document.createElement('input');
      scoreInp.type = 'number';
      scoreInp.className = 'ng-input';
      scoreInp.min = '60';
      scoreInp.max = '98';
      scoreInp.value = String(node.params?.targetScore || 88);
      scoreInp.onchange = () => {
        node.params.targetScore = Math.max(60, Math.min(98, Math.round(Number(scoreInp.value) || 88)));
        scoreInp.value = String(node.params.targetScore);
        hooks.changed();
      };
      scoreField.append(scoreInp);
      numRow.append(maxField, scoreField);
      body.append(numRow);

      const auditRow = document.createElement('div');
      auditRow.className = 'ng-row2';
      const auditToggleField = document.createElement('label');
      auditToggleField.className = 'ng-field';
      auditToggleField.innerHTML = `<span>${tr('拆件结构审计', 'Split Struct Audit')}</span><select>
        <option value="on">${tr('开启 (推荐防脑补)', 'Enabled')}</option>
        <option value="off">${tr('关闭', 'Disabled')}</option>
      </select>`;
      const auditToggleSel = auditToggleField.querySelector('select');
      auditToggleSel.value = node.params?.enableSplitAudit !== false ? 'on' : 'off';
      auditToggleSel.onchange = () => {
        node.params.enableSplitAudit = auditToggleSel.value === 'on';
        hooks.changed();
      };

      const splitThrField = document.createElement('label');
      splitThrField.className = 'ng-field';
      splitThrField.innerHTML = `<span>${tr('拆件及格分 (%)', 'Split Threshold (%)')}</span>`;
      const splitThrInp = document.createElement('input');
      splitThrInp.type = 'number';
      splitThrInp.className = 'ng-input';
      splitThrInp.min = '60';
      splitThrInp.max = '98';
      splitThrInp.value = String(node.params?.splitAuditThreshold ?? 85);
      splitThrInp.onchange = () => {
        node.params.splitAuditThreshold = Math.max(60, Math.min(98, Math.round(Number(splitThrInp.value) || 85)));
        splitThrInp.value = String(node.params.splitAuditThreshold);
        hooks.changed();
        render();
      };
      splitThrField.append(splitThrInp);
      auditRow.append(auditToggleField, splitThrField);
      body.append(auditRow);

      const viewsAuditRow = document.createElement('div');
      viewsAuditRow.className = 'ng-row2';
      const vaToggleField = document.createElement('label');
      vaToggleField.className = 'ng-field';
      vaToggleField.innerHTML = `<span>${tr('多视图对齐打分', 'Views Align Audit')}</span><select>
        <option value="on">${tr('开启 (防六视错位)', 'Enabled')}</option>
        <option value="off">${tr('关闭', 'Disabled')}</option>
      </select>`;
      const vaToggleSel = vaToggleField.querySelector('select');
      vaToggleSel.value = node.params?.enableViewsAudit !== false ? 'on' : 'off';
      vaToggleSel.onchange = () => {
        node.params.enableViewsAudit = vaToggleSel.value === 'on';
        hooks.changed();
      };

      const vaThrField = document.createElement('label');
      vaThrField.className = 'ng-field';
      vaThrField.innerHTML = `<span>${tr('多视及格分 (%)', 'Views Threshold (%)')}</span>`;
      const vaThrInp = document.createElement('input');
      vaThrInp.type = 'number';
      vaThrInp.className = 'ng-input';
      vaThrInp.min = '60';
      vaThrInp.max = '98';
      vaThrInp.value = String(node.params?.viewsAuditThreshold ?? 85);
      vaThrInp.onchange = () => {
        node.params.viewsAuditThreshold = Math.max(60, Math.min(98, Math.round(Number(vaThrInp.value) || 85)));
        vaThrInp.value = String(node.params.viewsAuditThreshold);
        hooks.changed();
        render();
      };
      vaThrField.append(vaThrInp);
      viewsAuditRow.append(vaToggleField, vaThrField);
      body.append(viewsAuditRow);

      // Upstream whole-model views status banner / quick wire button
      const guideEdgeForAs = incomingEdges(g, node.id, 'guide')[0];
      const upBal = guideEdgeForAs ? getNode(g, guideEdgeForAs.fromNode) : null;
      if (upBal?.type === 'balance_views') {
        const wholeBanner = document.createElement('div');
        wholeBanner.className = 'ng-whole-views-banner';
        const balKeys = getViewKeysForNode(upBal);
        const balReady = balKeys.every(k => Boolean(upBal.data?.views?.[k]?.sha256));
        const lbl = balReady
          ? (upBal.data?.confirmed
              ? tr(`✅ 已锚定前置整机 ${balKeys.length} 视图 (已定稿)`, `✅ Whole-Model ${balKeys.length}-Views Confirmed`)
              : tr(`📐 前置整机 ${balKeys.length} 视图已生成 (待定稿)`, `📐 Whole-Model ${balKeys.length}-Views Ready (Unconfirmed)`))
          : tr(`⏳ 等待前置整机 ${balKeys.length} 视图生成`, `⏳ Waiting for Whole-Model ${balKeys.length}-Views`);
        wholeBanner.textContent = lbl;
        body.append(wholeBanner);
      } else if (!isNodeLocked(node.id)) {
        const wireWholeBtn = document.createElement('button');
        wireWholeBtn.type = 'button';
        wireWholeBtn.className = 'ng-btn cyan';
        wireWholeBtn.style.justifyContent = 'center';
        wireWholeBtn.textContent = tr('🔗 接入前置整机六视图（防跨底座误拆）', '🔗 Wire Upstream Whole-Model 6-Views');
        wireWholeBtn.onclick = () => {
          pushUndo();
          let bal = g.nodes.find(n => n.type === 'balance_views') || null;
          if (!bal) {
            bal = createNode('balance_views', Math.max(360, (node.x || 760) - 390), node.y || 120, {
              partName: '整机正交六视图（前置蓝图）',
              promptHint: '先生成整机正/左/右/背/顶/底正交六视图，锁死全局空间布局、背面结构、顶部/安装位坐标与真实底座',
              pose: 'natural',
              viewCount: 6,
              resolution: 1024,
              requireConfirm: true,
            });
            g.nodes.push(bal);
            const srcN = g.nodes.find(n => n.type === 'source_image');
            const stN = g.nodes.find(n => n.type === 'style_ref');
            if (srcN) connectPorts(g, srcN.id, 'image', bal.id, 'source');
            if (stN) connectPorts(g, stN.id, 'style', bal.id, 'style');
          } else {
            bal.params.viewCount = 6;
            bal.params.pose = 'natural';
            bal.params.requireConfirm = true;
            bal.data.views ??= {};
            for (const vk of GRAPH_VIEWS_6) {
              if (!(vk in bal.data.views)) bal.data.views[vk] = null;
            }
          }
          connectPorts(g, bal.id, 'guide', node.id, 'guide');
          autoLayoutNodeGraph(g, {compact: Boolean(g.compactPreviewMode)});
          hooks.changed();
          render();
          fitCanvas(false);
        };
        body.append(wireWholeBtn);
      }

      const promptField = document.createElement('label');
      promptField.className = 'ng-field';
      promptField.innerHTML = `<span>${tr('自动拆件要求（可选）', 'Auto-Split Instruction (Optional)')}</span>`;
      const promptInp = document.createElement('input');
      promptInp.className = 'ng-input';
      promptInp.value = node.params?.splitPrompt || '';
      promptInp.placeholder = tr('如：把武器、胸甲、背包分别拆为独立硬表面部件', 'e.g. Split weapon, armor, and backpack separately');
      promptInp.onchange = () => {
        node.params.splitPrompt = promptInp.value.trim();
        hooks.changed();
        updateStatusesOnly();
      };
      promptField.append(promptInp);
      body.append(promptField);

      // BOM Part List preview & quick editor
      const bomBox = document.createElement('div');
      bomBox.className = 'ng-bom-list';
      bomBox.dataset.compactKeep = '1';
      const bomHead = document.createElement('div');
      bomHead.className = 'ng-bom-head';
      const bomParts = Array.isArray(node.data?.bomParts) ? node.data.bomParts : [];
      bomHead.innerHTML = `<span>${tr(`📋 拆件清单 BOM (${bomParts.length} 件)`, `📋 Split BOM (${bomParts.length})`)}</span>`;
      const addBomBtn = document.createElement('button');
      addBomBtn.type = 'button';
      addBomBtn.className = 'ng-pill';
      addBomBtn.textContent = tr('+ 加一件', '+ Add');
      addBomBtn.onclick = () => {
        if (isNodeLocked(node.id)) return;
        pushUndo();
        node.data.bomParts = Array.isArray(node.data.bomParts) ? node.data.bomParts : [];
        const nIdx = node.data.bomParts.length + 1;
        node.data.bomParts.push({
          partId: `part_${nIdx}_${crypto.randomUUID().slice(0, 4)}`,
          partName: tr(`独立部件 ${nIdx}`, `Part ${nIdx}`),
          surfaceType: 'hard_surface',
          symmetryX: false,
          viewCount: Number(node.params?.defaultViews) === 4 ? 4 : 6,
          splitHint: '',
        });
        hooks.changed();
        render();
      };
      bomHead.append(addBomBtn);
      bomBox.append(bomHead);

      if (bomParts.length === 0) {
        const empty = document.createElement('div');
        empty.style.cssText = 'font-size:11px;color:#64748b;padding:4px 2px';
        empty.textContent = tr('点击下方「复制自动拆件指令」由 AI 自动规划，或点右上「+ 加一件」手动增删。', 'Copy AI Auto-Split Prompt or click + Add to author BOM parts.');
        bomBox.append(empty);
      } else {
        bomParts.forEach((bp, idx) => {
          const row = document.createElement('div');
          row.className = 'ng-bom-row';
          const nameIn = document.createElement('input');
          nameIn.className = 'ng-bom-name';
          nameIn.value = bp.partName || '';
          nameIn.onchange = () => {
            bp.partName = nameIn.value.trim() || `部件 ${idx + 1}`;
            hooks.changed();
          };
          const tag = document.createElement('span');
          tag.className = 'ng-bom-tag';
          tag.textContent = `${bp.surfaceType === 'hard_surface' ? '硬表面' : bp.surfaceType === 'organic' ? '有机' : '通用'}·${bp.viewCount === 4 ? '4视' : '6视'}`;
          const rmBtn = document.createElement('button');
          rmBtn.type = 'button';
          rmBtn.className = 'ng-bom-del';
          rmBtn.textContent = '×';
          rmBtn.onclick = () => {
            if (isNodeLocked(node.id)) return;
            pushUndo();
            node.data.bomParts.splice(idx, 1);
            hooks.changed();
            render();
          };
          row.append(nameIn, tag, rmBtn);
          bomBox.append(row);
        });
      }
      body.append(bomBox);

      const actCol = document.createElement('div');
      actCol.style.cssText = 'display:flex;flex-direction:column;gap:5px';
      actCol.dataset.compactKeep = '1';
      const reqBomBtn = document.createElement('button');
      reqBomBtn.type = 'button';
      reqBomBtn.className = 'ng-btn primary ng-single-req-btn';
      reqBomBtn.dataset.allowWhenLocked = '1';
      reqBomBtn.style.justifyContent = 'center';
      reqBomBtn.disabled = Boolean(hooks.session?.()?.isRequestingViews?.());
      reqBomBtn.textContent = tr('🧠 AI 拆分图 (BOM)', '🧠 AI Split (BOM)');
      reqBomBtn.onclick = () => hooks.runAgyMaster?.({intentStage: 'split', targetNodeIds: [node.id]});

      const spawnBtn = document.createElement('button');
      spawnBtn.type = 'button';
      spawnBtn.className = 'ng-btn emerald ng-spawn-bom-btn';
      spawnBtn.style.justifyContent = 'center';
      spawnBtn.disabled = bomParts.length === 0;
      spawnBtn.textContent = tr('🌿 按当前 BOM 派生/同步下游节点链', '🌿 Spawn/Sync Downstream Chains from BOM');
      spawnBtn.onclick = () => {
        pushUndo();
        const res = syncAutoSplitDownstreamBranches(g, node.id);
        hooks.changed();
        render();
        fitCanvas(false);
        hooks.toast(tr(
          `✓ 已按 BOM 同步 ${res.branches.length} 条拆件→确认→多视图→BlenderMCP建模→打分闭环链（新建 ${res.created.length} 个节点）`,
          `✓ Synced ${res.branches.length} BOM pipeline chain(s) (${res.created.length} new nodes)`
        ), 4200);
      };
      actCol.append(reqBomBtn, spawnBtn);
      if (isNodeLocked(node.id)) {
        const unlockBtn = document.createElement('button');
        unlockBtn.type = 'button';
        unlockBtn.className = 'ng-btn danger ng-unlock-node-btn';
        unlockBtn.dataset.allowWhenLocked = '1';
        unlockBtn.style.justifyContent = 'center';
        unlockBtn.textContent = tr('🔓 解锁此节点', '🔓 Unlock Node');
        unlockBtn.onclick = () => void unlockSpecificNodes([node.id]);
        actCol.append(unlockBtn);
      }
      body.append(actCol);
      return body;
    }

    if (node.type === 'part_design') {
      const nameField = document.createElement('label');
      nameField.className = 'ng-field';
      nameField.innerHTML = `<span>${tr('拆分部件名称（AI 按此名称独立拆出）', 'Part Name (Target component to isolate)')}</span>`;
      const nameInp = document.createElement('input');
      nameInp.className = 'ng-input part-name-input';
      nameInp.value = node.params?.partName || '';
      nameInp.placeholder = tr('如：长剑武器 / 肩甲护盾 / 头饰发冠 / 外套', 'e.g. Broadsword / Shoulder Armor / Headpiece');
      nameInp.onchange = () => {
        const oldVal = node.params.partName || '';
        const val = nameInp.value.trim() || '未命名部件';
        node.params.partName = val;
        for (const e of outgoingEdges(g, node.id, 'image')) {
          const dn = getNode(g, e.toNode);
          if (dn?.type === 'part_views' && (!dn.params?.partName || dn.params.partName === oldVal || dn.params.partName === '新部件')) {
            dn.params.partName = val;
            for (const ve of outgoingEdges(g, dn.id, 'views')) {
              const mn = getNode(g, ve.toNode);
              if (mn?.type === 'tripo_mesh') mn.params.title = `Tripo · ${val}`;
            }
          }
        }
        hooks.changed();
        render();
      };
      nameField.append(nameInp);
      body.append(nameField);

      const metaRow = document.createElement('div');
      metaRow.className = 'ng-row2';
      const surfField = document.createElement('label');
      surfField.className = 'ng-field';
      surfField.innerHTML = `<span>${tr('表面工艺类型', 'Surface Type')}</span><select>
        <option value="general">${tr('通用独立部件', 'General Part')}</option>
        <option value="hard_surface">${tr('硬表面/机械 (BlenderMCP)', 'Hard-Surface / Mech')}</option>
        <option value="organic">${tr('有机体/角色/服饰', 'Organic / Cloth')}</option>
      </select>`;
      const surfSel = surfField.querySelector('select');
      surfSel.value = node.params?.surfaceType || 'general';
      surfSel.onchange = () => {
        node.params.surfaceType = surfSel.value;
        hooks.changed();
        updateStatusesOnly();
      };

      const resField = document.createElement('label');
      resField.className = 'ng-field';
      resField.innerHTML = `<span>${tr('设计图分辨率', 'Resolution')}</span><select><option value="1024">1024 px</option><option value="2048">2048 px (2K)</option></select>`;
      const resSel = resField.querySelector('select');
      resSel.value = String(node.params?.resolution || 1024);
      resSel.onchange = () => {
        node.params.resolution = Number(resSel.value);
        hooks.changed();
        updateStatusesOnly();
      };
      metaRow.append(surfField, resField);
      body.append(metaRow);

      body.append(buildPartMaskBox(g, node));

      const splitField = document.createElement('label');
      splitField.className = 'ng-field';
      splitField.innerHTML = `<span>${tr('拆件与遮挡补全说明（可选）', 'Split & Occlusion Note (Optional)')}</span>`;
      const splitInp = document.createElement('input');
      splitInp.className = 'ng-input';
      splitInp.value = node.params?.splitHint || '';
      splitInp.placeholder = tr('如：去除手部遮挡、补全握柄与对称护手，90°垂直端正摆放', 'e.g. Strip gripping fingers, reconstruct full hilt upright');
      splitInp.onchange = () => {
        node.params.splitHint = splitInp.value.trim();
        hooks.changed();
        updateStatusesOnly();
      };
      splitField.append(splitInp);
      body.append(splitField);

      if (node.params?.mountBase) {
        const mb = document.createElement('div');
        mb.className = 'ng-mount-badge';
        mb.textContent = `🔩 ${tr('安装底座', 'Mount')}: ${node.params.mountBase}`;
        mb.title = node.params.mountBase;
        body.append(mb);
      }

      const pdAuditRow = document.createElement('div');
      pdAuditRow.className = 'ng-row2';
      const pdAuditToggleField = document.createElement('label');
      pdAuditToggleField.className = 'ng-field';
      pdAuditToggleField.innerHTML = `<span>${tr('拆分结构打分', 'Split Audit')}</span><select>
        <option value="on">${tr('开启审计', 'Enabled')}</option>
        <option value="off">${tr('免审跳过', 'Bypass')}</option>
      </select>`;
      const pdAuditSel = pdAuditToggleField.querySelector('select');
      pdAuditSel.value = node.params?.enableSplitAudit ? 'on' : 'off';
      pdAuditSel.onchange = () => {
        node.params.enableSplitAudit = pdAuditSel.value === 'on';
        hooks.changed();
        render();
      };

      const pdThrField = document.createElement('label');
      pdThrField.className = 'ng-field';
      pdThrField.innerHTML = `<span>${tr('及格分 (%)', 'Pass (%)')}</span>`;
      const pdThrInp = document.createElement('input');
      pdThrInp.type = 'number';
      pdThrInp.className = 'ng-input';
      pdThrInp.min = '60';
      pdThrInp.max = '98';
      pdThrInp.value = String(node.params?.splitThreshold ?? 85);
      pdThrInp.onchange = () => {
        node.params.splitThreshold = Math.max(60, Math.min(98, Math.round(Number(pdThrInp.value) || 85)));
        pdThrInp.value = String(node.params.splitThreshold);
        hooks.changed();
        render();
      };
      pdThrField.append(pdThrInp);
      pdAuditRow.append(pdAuditToggleField, pdThrField);
      body.append(pdAuditRow);

      // Active Design Preview & Drag-Drop Paint-Over Upload Zone
      const activeDoc = node.data?.image;
      const designUrl = fileUrl(activeDoc);
      const revs = Array.isArray(node.data?.revisions) ? node.data.revisions : [];
      const activeRev = revs.find(r => r.id === node.data?.selectedRevisionId) || revs[revs.length - 1] || null;
      const hasDesign = Boolean(designUrl && activeDoc?.sha256);

      const drop = document.createElement('div');
      drop.className = 'ng-design-drop';
      drop.dataset.compactKeep = '1';
      if (hasDesign) {
        const img = document.createElement('img');
        img.src = designUrl;
        img.alt = node.params?.partName || '';
        img.decoding = 'async';
        drop.append(img);
        const verTag = document.createElement('span');
        verTag.className = 'ng-design-ver-tag';
        verTag.textContent = activeRev?.label || (activeDoc.width ? `${activeDoc.width}px` : 'v1');
        drop.append(verTag);
        drop.title = tr('点击放大检视母版设计图（也可直接拖入手绘修改图追加为新版本）', 'Click to inspect full-size master design (or drop paintover to add new revision)');
      } else {
        const hint = document.createElement('div');
        hint.className = 'ng-drop-hint';
        hint.textContent = tr(
          '点击「复制拆件指令」由 AI 独立拆出该部件\n或直接点击 / 拖入本地部件设计图',
          'Copy AI Split Prompt to isolate this part,\nor click / drop a local part design image'
        );
        hint.style.whiteSpace = 'pre-line';
        drop.append(hint);
      }
      drop.onclick = () => {
        if (hasDesign) {
          openDesignPreview(node.id);
        } else {
          if (isNodeLocked(node.id)) {
            hooks.toast(tr('🔒 该节点正在锁定执行中', '🔒 Node is locked'));
            return;
          }
          pendingUploadTarget = {nodeId: node.id, viewKey: null};
          hiddenImgPicker.click();
        }
      };
      drop.ondragover = ev => { ev.preventDefault(); drop.style.borderColor = '#2dd4bf'; };
      drop.ondragleave = () => { drop.style.borderColor = ''; };
      drop.ondrop = ev => {
        ev.preventDefault();
        drop.style.borderColor = '';
        const file = ev.dataTransfer?.files?.[0];
        if (file) void handleImageUpload(file, node.id, null);
      };
      body.append(drop);

      // Version Revision History Pills (v1 / v2 / v3...)
      if (revs.length > 0) {
        const revRow = document.createElement('div');
        revRow.className = 'ng-rev-pills';
        const revLbl = document.createElement('span');
        revLbl.style.cssText = 'font-size:10.5px;color:#94a3b8;margin-right:2px';
        revLbl.textContent = tr('版本:', 'Rev:');
        revRow.append(revLbl);
        revs.forEach((rev, rIdx) => {
          const b = document.createElement('button');
          b.type = 'button';
          const isCur = (node.data.selectedRevisionId || revs[revs.length - 1].id) === rev.id;
          b.className = 'ng-pill' + (isCur ? ' active' : '');
          b.textContent = rev.label || `v${rIdx + 1}`;
          b.title = rev.note || `${rev.label || `v${rIdx + 1}`} (${rev.width || ''}×${rev.height || ''})`;
          b.onclick = () => {
            if (isNodeLocked(node.id)) return;
            node.data.selectedRevisionId = rev.id;
            node.data.image = {
              path: rev.path,
              sha256: rev.sha256,
              filename: rev.filename,
              mime: rev.mime,
              width: rev.width,
              height: rev.height,
            };
            node.data.confirmed = false;
            node.data.confirmedRevisionId = '';
            hooks.changed();
            render();
          };
          revRow.append(b);
        });
        body.append(revRow);
      }

      // Phase B Iterative Refinement Box (shown prominently once v1 exists)
      if (hasDesign) {
        const refineBox = document.createElement('div');
        refineBox.className = 'ng-refine-box';

        const rHead = document.createElement('div');
        rHead.className = 'ng-refine-box-title';
        rHead.innerHTML = `<span>${tr(`🎨 设计细化迭代（下一版 v${revs.length + 1}）`, `🎨 Iterative Design Refinement (Next: v${revs.length + 1})`)}</span>`;
        refineBox.append(rHead);

        const modeSel = document.createElement('select');
        modeSel.style.cssText = 'height:26px;font-size:11px;background:#0d1322;color:#f1f5f9;border:1px solid rgba(45,212,191,0.4);border-radius:5px;padding:0 6px';
        const refModes = [
          ['enhance_detail', tr('增强结构与细节层次（推荐）', 'Enhance Structural Detail (Recommended)')],
          ['keep_silhouette', tr('保持外轮廓锁定 · 仅精修表面纹理/分缝', 'Lock Silhouette · Refine Surface & Seams Only')],
          ['redesign_structure', tr('允许重构局部立体造型与机械层次', 'Redesign Local 3D Structure & Layers')],
        ];
        for (const [val, lbl] of refModes) {
          const opt = document.createElement('option');
          opt.value = val;
          opt.textContent = lbl;
          modeSel.append(opt);
        }
        modeSel.value = node.params?.refineMode || 'enhance_detail';
        modeSel.onchange = () => {
          node.params.refineMode = modeSel.value;
          hooks.changed();
          updateStatusesOnly();
        };

        const refTa = document.createElement('textarea');
        refTa.className = 'ng-textarea';
        refTa.rows = 2;
        refTa.value = node.params?.refinePrompt || '';
        refTa.placeholder = tr(
          '输入本轮细化要求，如：增加倒角与机械分缝、护手加六边形铆钉、细化金边浮雕并保持左右严格对称…',
          'Describe refinement edits, e.g. add crisp bevels, panel seams, hexagonal rivets, sharper engraving...'
        );
        refTa.oninput = () => {
          node.params.refinePrompt = refTa.value;
          if (node.params.requireConfirm && node.data?.confirmed) {
            node.data.confirmed = false;
          }
          hooks.changed();
          updateStatusesOnly();
          syncToolbarButtons();
        };

        refineBox.append(modeSel, refTa);
        body.append(refineBox);
      } else {
        const tip = document.createElement('div');
        tip.style.cssText = 'font-size:10.5px;color:#64748b;line-height:1.4';
        tip.textContent = tr(
          '提示：拆出首版（v1）后可反复细化，点击下方「✓ 确认定稿」后解锁下游多视图节点。',
          'Tip: Once v1 is split, refine iteratively and click "Confirm Design" to unlock downstream multi-view nodes.'
        );
        body.append(tip);
      }

      // Explicit User Confirmation Gate Button ("每个节点确认后视图节点")
      if (node.params?.requireConfirm || hasDesign) {
        const isConfirmed = Boolean(node.data?.confirmed);
        const confirmBtn = document.createElement('button');
        confirmBtn.type = 'button';
        confirmBtn.className = 'ng-btn ng-confirm-design-btn ' + (isConfirmed ? 'emerald' : 'amber');
        confirmBtn.dataset.compactKeep = '1';
        confirmBtn.style.justifyContent = 'center';
        confirmBtn.disabled = !hasDesign;
        confirmBtn.textContent = isConfirmed
          ? tr('✅ 已确认定稿 · 下游视图已解锁（点击可撤回）', '✅ Confirmed · Views Unlocked (Click to Revoke)')
          : hasDesign
            ? tr('✓ 确认此拆分件定稿（解锁下游多视图）', '✓ Confirm Part Design (Unlock Multi-Views)')
            : tr('⏳ 待生成拆分设计图后确认定稿', '⏳ Awaiting Split Image to Confirm');
        confirmBtn.onclick = () => {
          if (!hasDesign || isNodeLocked(node.id)) return;
          pushUndo();
          node.params.requireConfirm = true;
          node.data.confirmed = !Boolean(node.data.confirmed);
          node.data.confirmedRevisionId = node.data.confirmed ? (node.data.selectedRevisionId || '') : '';
          hooks.changed();
          render();
          hooks.toast(
            node.data.confirmed
              ? tr(`✅ 已确认「${node.params.partName}」定稿，下游多视图节点已解锁！`, `✅ Confirmed "${node.params.partName}" — downstream views unlocked!`)
              : tr(`↩ 已撤回「${node.params.partName}」定稿，可继续细化设计`, `↩ Revoked confirmation on "${node.params.partName}"`)
          );
        };
        body.append(confirmBtn);
      }

      // Action buttons row (Prompt Copy + Manual Upload + Export PNG)
      const actRow = document.createElement('div');
      actRow.style.cssText = 'display:grid;grid-template-columns:1fr auto auto;gap:5px';
      actRow.dataset.compactKeep = '1';

      const singleReqBtn = document.createElement('button');
      singleReqBtn.type = 'button';
      singleReqBtn.className = 'ng-btn ng-single-req-btn' + (hasDesign ? ' primary' : '');
      singleReqBtn.dataset.allowWhenLocked = '1';
      singleReqBtn.style.justifyContent = 'center';
      singleReqBtn.disabled = Boolean(hooks.session?.()?.isRequestingViews?.());
      singleReqBtn.textContent = hasDesign
        ? tr('🧠 AI 细化此件', '🧠 AI Refine Part')
        : tr('🧠 AI 独立拆件', '🧠 AI Split Part');
      singleReqBtn.title = tr('通知 AI 助手执行该节点的拆件或细化', 'Ask AI assistant to split or refine this node');
      singleReqBtn.onclick = () => hooks.runAgyMaster?.({intentStage: 'split', targetNodeIds: [node.id]});

      const upBtn = document.createElement('button');
      upBtn.type = 'button';
      upBtn.className = 'ng-btn';
      upBtn.style.padding = '4px 7px';
      upBtn.title = tr('上传本地手绘修改稿（自动追加新版本，不覆盖旧版）', 'Upload manual paintover (appends new revision)');
      upBtn.textContent = tr('📂 手绘', '📂 Up');
      upBtn.onclick = () => {
        pendingUploadTarget = {nodeId: node.id, viewKey: null};
        hiddenImgPicker.click();
      };

      const expBtn = document.createElement('button');
      expBtn.type = 'button';
      expBtn.className = 'ng-btn violet';
      expBtn.dataset.allowWhenLocked = '1';
      expBtn.style.padding = '4px 7px';
      expBtn.disabled = !hasDesign;
      expBtn.title = hasDesign ? tr('导出当前母版设计图 PNG', 'Download active design PNG') : tr('尚未生成设计图', 'No design image yet');
      expBtn.textContent = '⬇';
      expBtn.onclick = () => {
        if (!activeDoc?.path) return;
        const bytes = hooks.get().files.get(activeDoc.path);
        if (!bytes) return;
        const ext = extFromDocPath(activeDoc.path, activeDoc.mime);
        const safePart = sanitizeZipSeg(node.params?.partName || node.id, 'part_design');
        hooks.download?.(new Blob([bytes], {type: activeDoc.mime || 'image/png'}), `${safePart}_${activeRev?.label || 'design'}.${ext}`);
      };

      actRow.append(singleReqBtn, upBtn, expBtn);
      body.append(actRow);

      if (hasDesign && (node.params?.enableSplitAudit || node.data?.splitAudit)) {
        const sa = node.data?.splitAudit;
        const saStale = sa && node.data?.image?.sha256 && sa.imageSha256 !== node.data.image.sha256;
        if (sa && !saStale) {
          const auditBox = document.createElement('div');
          const passed = splitAuditPassed(node);
          auditBox.className = `ng-split-audit-box ng-scorer-gauge ${passed ? 'pass' : 'fail'}`;
          auditBox.dataset.compactKeep = '1';
          const thrVal = auditTarget(node.params?.splitThreshold);
          const pct = sa.score != null ? Math.max(0, Math.min(100, Number(sa.score))) : 0;
          const tag = sa.bomOverGrouped
            ? tr('BOM过粗·建议拆细', 'BOM Over-Grouped')
            : passed
              ? tr('结构通过 ✓', 'Audit Passed ✓')
              : tr('待修补返工', 'Needs Re-Split');
          auditBox.innerHTML = `
            <div class="ng-scorer-gauge-top">
              <span class="ng-scorer-stage-tag">${tag}</span>
              <strong class="ng-scorer-big">${sa.score ?? '--'}%</strong>
              <span class="ng-scorer-target">≥ ${thrVal}%</span>
            </div>
            <div class="ng-scorer-bar-track">
              <div class="ng-scorer-bar-fill" style="width:${pct}%"></div>
              <div class="ng-scorer-bar-marker" style="left:${Math.min(100, thrVal)}%"></div>
            </div>
          `;
          if (Array.isArray(sa.defects) && sa.defects.length) {
            const mPills = document.createElement('div');
            mPills.className = 'ng-scorer-metrics';
            for (const d of sa.defects.slice(0, 3)) {
              const sp = document.createElement('span');
              sp.textContent = d.code || 'DEFECT';
              sp.title = d.cause || '';
              mPills.append(sp);
            }
            auditBox.append(mPills);
          }
          const boardUrl = fileUrl(sa.boardImage);
          if (boardUrl) {
            const thumb = document.createElement('div');
            thumb.className = 'ng-scorer-board-thumb';
            thumb.dataset.compactKeep = '1';
            const img = document.createElement('img');
            img.src = boardUrl;
            img.alt = 'Split Audit Board';
            img.decoding = 'async';
            const cap = document.createElement('span');
            cap.textContent = tr('🔍 点击查看三联拆件诊断板与 5 维评分', '🔍 Inspect 3-Column Split Audit Board');
            thumb.append(img, cap);
            thumb.onclick = () => openSplitAuditModal(node.id);
            auditBox.append(thumb);
          }
          body.append(auditBox);
        }

        const scoreSplitBtn = document.createElement('button');
        scoreSplitBtn.type = 'button';
        scoreSplitBtn.className = 'ng-btn cyan ng-single-req-btn';
        scoreSplitBtn.dataset.allowWhenLocked = '1';
        scoreSplitBtn.style.justifyContent = 'center';
        scoreSplitBtn.disabled = Boolean(hooks.session?.()?.isRequestingViews?.());
        scoreSplitBtn.textContent = tr('🎯 AI 拆分结构打分', '🎯 AI Split Audit');
        scoreSplitBtn.onclick = () => hooks.runAgyMaster?.({intentStage: 'scoring', targetNodeIds: [node.id]});
        body.append(scoreSplitBtn);
      }

      // Downstream Multi-View Handoff Row
      const connectedDownViews = outgoingEdges(g, node.id, 'image')
        .map(e => getNode(g, e.toNode))
        .filter(n => n?.type === 'part_views');

      if (connectedDownViews.length === 0) {
        const spawnBtn = document.createElement('button');
        spawnBtn.type = 'button';
        spawnBtn.className = 'ng-btn emerald';
        spawnBtn.style.justifyContent = 'center';
        spawnBtn.textContent = tr('➕ 派生下游正交四视图 + 3D 节点', '➕ Spawn Downstream 4-Views + 3D');
        spawnBtn.onclick = () => spawnDownstreamViewsFromDesign(node.id);
        body.append(spawnBtn);
      } else {
        const downRow = document.createElement('div');
        downRow.style.cssText = 'display:grid;grid-template-columns:1fr auto;gap:5px';
        const runDownBtn = document.createElement('button');
        runDownBtn.type = 'button';
        runDownBtn.className = 'ng-btn emerald ng-single-req-btn';
        runDownBtn.dataset.allowWhenLocked = '1';
        runDownBtn.style.justifyContent = 'center';
        runDownBtn.disabled = !hasDesign || Boolean(hooks.session?.()?.isRequestingViews?.());
        runDownBtn.textContent = tr('🧠 满意 · 生成下游视图', '📐 Approved · Generate Views');
        runDownBtn.title = hasDesign
          ? tr('由 AI 助手生成下游正交四视图', 'Generate downstream orthographic 4-views via AI assistant')
          : tr('请先完成拆件/细化后再生成下游四视图', 'Complete split/refinement first');
        runDownBtn.onclick = () => hooks.runAgyMaster?.({intentStage: 'views', targetNodeIds: connectedDownViews.map(v => v.id)});

        const addMoreBtn = document.createElement('button');
        addMoreBtn.type = 'button';
        addMoreBtn.className = 'ng-btn';
        addMoreBtn.style.padding = '4px 7px';
        addMoreBtn.title = tr('再派生一组下游四视图节点（如不同姿态变体）', 'Spawn another downstream 4-views node');
        addMoreBtn.textContent = '+4视图';
        addMoreBtn.onclick = () => spawnDownstreamViewsFromDesign(node.id);
        downRow.append(runDownBtn, addMoreBtn);
        body.append(downRow);
      }

      if (isNodeLocked(node.id)) {
        const unlockNodeBtn = document.createElement('button');
        unlockNodeBtn.type = 'button';
        unlockNodeBtn.className = 'ng-btn danger ng-unlock-node-btn';
        unlockNodeBtn.dataset.allowWhenLocked = '1';
        unlockNodeBtn.style.justifyContent = 'center';
        unlockNodeBtn.textContent = tr('🔓 解锁此节点（允许修改与上传）', '🔓 Unlock This Node');
        unlockNodeBtn.onclick = () => void unlockSpecificNodes([node.id]);
        body.append(unlockNodeBtn);
      }
      return body;
    }

    if (node.type === 'part_views' || node.type === 'balance_views') {
      if (node.type === 'part_views') {
        const srcEdgeForPv = incomingEdges(g, node.id, 'source')[0];
        const srcNodeForPv = srcEdgeForPv ? getNode(g, srcEdgeForPv.fromNode) : null;

        if (srcNodeForPv?.type === 'part_design') {
          const banner = document.createElement('div');
          banner.className = 'ng-upstream-design-banner';
          const thumbWrap = document.createElement('div');
          thumbWrap.className = 'ng-upstream-design-thumb';
          const upUrl = fileUrl(srcNodeForPv.data?.image);
          if (upUrl) {
            const img = document.createElement('img');
            img.src = upUrl;
            img.alt = '';
            img.decoding = 'async';
            thumbWrap.append(img);
          } else {
            thumbWrap.textContent = '⏳';
          }
          const info = document.createElement('div');
          info.style.cssText = 'flex:1;min-width:0;display:flex;flex-direction:column;gap:2px';
          const t1 = document.createElement('span');
          t1.style.cssText = 'font-size:11px;font-weight:700;color:#5eead4;overflow:hidden;text-overflow:ellipsis;white-space:nowrap';
          t1.textContent = tr(
            `🔒 锁定细化母版：${srcNodeForPv.params?.partName || srcNodeForPv.id}`,
            `🔒 Locked Master: ${srcNodeForPv.params?.partName || srcNodeForPv.id}`
          );
          const t2 = document.createElement('span');
          t2.style.cssText = 'font-size:10px;color:#94a3b8';
          const hardTag = srcNodeForPv.params?.surfaceType === 'hard_surface' ? tr(' · 硬表面模式', ' · Hard-Surface') : '';
          t2.textContent = upUrl
            ? tr(`上游细化稿已就绪${hardTag}，四视图将 100% 对齐`, `Refined master ready${hardTag} · 100% locked`)
            : tr('等待上游「拆分件细化」节点完成定稿', 'Waiting for upstream Part Split & Refine');
          info.append(t1, t2);
          banner.append(thumbWrap, info);
          body.append(banner);
        }

        const nameField = document.createElement('label');
        nameField.className = 'ng-field';
        nameField.innerHTML = '<span>拆出部件名称（AI 按此名称拆分）</span>';
        const nameInp = document.createElement('input');
        nameInp.className = 'ng-input part-name-input';
        nameInp.value = node.params?.partName || '';
        nameInp.placeholder = '如：无发裸脸 / 双马尾头发 / 翅膀 / 巨剑';
        nameInp.onchange = () => {
          const val = nameInp.value.trim() || '未命名部件';
          node.params.partName = val;
          for (const e of g.edges.filter(x => x.fromNode === node.id)) {
            const dn = getNode(g, e.toNode);
            if (dn?.type === 'tripo_mesh') dn.params.title = `Tripo · ${val}`;
          }
          hooks.changed();
          render();
        };
        nameField.append(nameInp);
        body.append(nameField);

        if (srcNodeForPv?.type === 'source_image' && !isNodeLocked(node.id)) {
          const spliceBtn = document.createElement('button');
          spliceBtn.type = 'button';
          spliceBtn.className = 'ng-btn ng-splice-design-btn';
          spliceBtn.style.cssText = 'justify-content:center;border-color:rgba(45,212,191,0.45);color:#5eead4;background:rgba(13,148,136,0.12)';
          spliceBtn.textContent = tr('🔧 在上游插入「拆分件细化」前置节点', '🔧 Splice Upstream "Part Split & Refine"');
          spliceBtn.title = tr('在主立绘与当前四视图之间插入拆件细化节点，方便先单独拆件并迭代细化设计再出四视图', 'Insert a Part Split & Refine node upstream to iterate on part design before multi-view');
          spliceBtn.onclick = () => spliceUpstreamPartDesign(node.id);
          body.append(spliceBtn);
        }

        body.append(buildPartMaskBox(g, node));
      } else {
        // balance_views: compact blueprint mode when pose==='natural' && custom proportion disabled, else live mannequin studio!
        const pSpec = ensureGraphProportionSpec(g);
        if (node.params?.pose === 'natural' && !pSpec.enabled) {
          const wholeBar = document.createElement('div');
          wholeBar.className = 'ng-whole-views-banner';
          wholeBar.dataset.compactKeep = '1';
          const lblSpan = document.createElement('span');
          lblSpan.textContent = tr('📐 整机正交总蓝图（先构图定底座，后拆件防错位）', '📐 Whole-Model Ortho Master Blueprint');
          const ratioBtn = document.createElement('button');
          ratioBtn.type = 'button';
          ratioBtn.className = 'ng-pill';
          ratioBtn.textContent = tr('体型比例', 'Proportions');
          ratioBtn.onclick = ev => { ev.stopPropagation(); openProportionStudio({autoEnableIfOff: true}); };
          wholeBar.append(lblSpan, ratioBtn);
          body.append(wholeBar);
        } else {
          const miniCard = document.createElement('div');
          miniCard.className = 'ng-prop-mini-card';
          miniCard.dataset.compactKeep = '1';
          miniCard.title = tr('点击打开可视化体型比例设计器，实时拖动滑块调整头身比、肩宽、腰胯与腿长', 'Click to open Live Body Proportion Studio');

          const miniCvs = document.createElement('canvas');
          miniCvs.className = 'ng-prop-mini-canvas';
          miniCvs.width = 160;
          miniCvs.height = 160;
          drawProportionMannequinToCanvas(miniCvs, pSpec, {
            size: 160,
            theme: pSpec.enabled ? 'light' : 'blueprint',
            showLabels: false,
          });

          const miniInfo = document.createElement('div');
          miniInfo.style.cssText = 'flex:1;min-width:0;display:flex;flex-direction:column;gap:3px';
          const line1 = document.createElement('strong');
          line1.style.cssText = 'font-size:11.5px;color:#5eead4';
          line1.textContent = pSpec.enabled
            ? `🧍 ${tr('自定义体型强约束已生效', 'Custom Body Proportions Active')}`
            : `🧍 ${tr('体型：保持原画比例', 'Body: Keep Source Art')}`;
          const line2 = document.createElement('span');
          line2.style.cssText = 'font-size:10.5px;color:#e2e8f0';
          line2.textContent = formatProportionSummary(pSpec, isEn());
          const line3 = document.createElement('span');
          line3.style.cssText = 'font-size:10px;color:#38bdf8';
          line3.textContent = tr('✏️ 点击实时调节肩宽/腰胯/腿长比例图…', '✏️ Click to live-adjust shoulder/hip/leg chart...');

          miniInfo.append(line1, line2, line3);
          miniCard.append(miniCvs, miniInfo);
          miniCard.onclick = () => openProportionStudio({autoEnableIfOff: true});
          body.append(miniCard);
        }
      }

      const hintField = document.createElement('label');
      hintField.className = 'ng-field';
      hintField.innerHTML = '<span>拆解细节补充（可选）</span>';
      const hintInp = document.createElement('input');
      hintInp.className = 'ng-input';
      hintInp.value = node.params?.promptHint || '';
      hintInp.placeholder = '如：去掉刘海遮挡画全额头 / 对称展开';
      hintInp.onchange = () => {
        node.params.promptHint = hintInp.value.trim();
        hooks.changed();
        updateStatusesOnly();
      };
      hintField.append(hintInp);

      const row = document.createElement('div');
      row.className = 'ng-row2';
      const poseField = document.createElement('label');
      poseField.className = 'ng-field';
      poseField.innerHTML = '<span>姿态标准</span><select><option value="natural">物件/建筑自然姿态</option><option value="t">T-Pose 水平展臂</option><option value="a">A-Pose 45°斜展臂</option></select>';
      const poseSel = poseField.querySelector('select');
      poseSel.value = node.params?.pose || 't';
      poseSel.onchange = () => { node.params.pose = poseSel.value; hooks.changed(); render(); };

      const resField = document.createElement('label');
      resField.className = 'ng-field';
      resField.innerHTML = '<span>视图分辨率</span><select><option value="1024">1024 px</option><option value="2048">2048 px (2K)</option></select>';
      const resSel = resField.querySelector('select');
      resSel.value = String(node.params?.resolution || 1024);
      resSel.onchange = () => { node.params.resolution = Number(resSel.value); hooks.changed(); updateStatusesOnly(); };

      row.append(poseField, resField);
      body.append(hintField, row);

      if (node.type === 'part_views' || node.type === 'balance_views') {
        const vcField = document.createElement('label');
        vcField.className = 'ng-field';
        if (node.type === 'balance_views') {
          vcField.innerHTML = `<span>${tr('视图数量（整机或比例参考）', 'View Layout (Whole Model or Scale Guide)')}</span><select class="ng-viewcount-select">
            <option value="6">${tr('正交六视图（含顶视/底视 · 复杂建筑与拆件推荐）', '6-Views (+ Top / Bottom · Recommended for Splitting)')}</option>
            <option value="5">${tr('正交五视图（正 / 左 / 右 / 背 / 顶）', '5 Views (Front / Left / Right / Back / Top)')}</option>
            <option value="4">${tr('正交四视图（正 / 左 / 右 / 背）', '4-Views (Front / Left / Right / Back)')}</option>
            <option value="3">${tr('全身三视图（正 / 侧 / 背 · 比例参考尺）', '3-Views (Front / Side / Back · Scale Guide)')}</option>
          </select>`;
        } else {
          vcField.innerHTML = `<span>${tr('视图数量（四视图 / 六视图）', 'View Layout (4-View / 6-View)')}</span><select class="ng-viewcount-select">
            <option value="4">${tr('四视图（正 / 左 / 右 / 背 · 常规角色与 Tripo）', '4-Views (Front / Left / Right / Back)')}</option>
            <option value="6">${tr('六视图（+ 顶视 / 底视 · 硬表面与 BlenderMCP 推荐）', '6-Views (+ Top / Bottom · Hard-Surface / Blender)')}</option>
          </select>`;
        }
        const vcSel = vcField.querySelector('select');
        vcSel.value = String(getViewKeysForNode(node).length);
        vcSel.onchange = () => {
          const nextVc = Number(vcSel.value);
          node.params.viewCount = getViewKeysForNode({type: node.type, params: {viewCount: nextVc}}).length;
          const nextKeys = getViewKeysForNode(node);
          node.data.views ??= {};
          for (const k of nextKeys) {
            if (!(k in node.data.views)) node.data.views[k] = null;
          }
          hooks.changed();
          render();
        };
        body.append(vcField);
      }

      const keys = getViewKeysForNode(node);
      let loadedViewCount = 0;
      const grid = document.createElement('div');
      grid.className = 'ng-views-grid' + (keys.length === 3 ? ' cols-3' : keys.length >= 5 ? ' cols-6' : '');
      grid.dataset.compactKeep = '1';
      for (const k of keys) {
        const cell = document.createElement('div');
        cell.className = 'ng-view-cell';
        const doc = node.data?.views?.[k];
        const u = fileUrl(doc);
        if (u) {
          loadedViewCount++;
          const img = document.createElement('img');
          img.src = u;
          img.alt = k;
          img.decoding = 'async';
          cell.append(img);
          zoomShortcut(cell, () => zoomView(node, k));
        }
        const tag = document.createElement('span');
        tag.textContent = VIEW_LABELS[k] || k;
        cell.append(tag);
        cell.title = u
          ? tr('点击同屏展开全部视图对比检视', 'Click to expand all views side-by-side')
          : tr('点击或拖入上传此视角图片', 'Click or drop to upload this view');
        cell.onclick = () => {
          pendingUploadTarget = {nodeId: node.id, viewKey: k};
          if (u) {
            openMultiViewInspector(node.id, k);
          } else {
            if (isNodeLocked(node.id)) {
              hooks.toast('🔒 该节点正在执行任务中，请等待 AI 生成视图完成');
              return;
            }
            hiddenImgPicker.click();
          }
        };
        cell.ondragover = ev => { ev.preventDefault(); cell.style.borderColor = '#38bdf8'; };
        cell.ondragleave = () => { cell.style.borderColor = ''; };
        cell.ondrop = ev => {
          ev.preventDefault();
          cell.style.borderColor = '';
          const file = ev.dataTransfer?.files?.[0];
          if (file) void handleImageUpload(file, node.id, k);
        };
        grid.append(cell);
      }
      body.append(grid);

      if (keys.length === 6) {
        const sixTip = document.createElement('div');
        sixTip.style.cssText = 'font-size:10px;color:#5eead4;line-height:1.35';
        sixTip.textContent = tr(
          '📐 六视图模式：含顶视(NumPad 7)与底视(Ctrl+7)；下游 Tripo 自动取正左右背建模，全部 6 图均可导出供硬表面/BlenderMCP 建模。',
          '📐 6-View Mode: includes Top & Bottom ortho; Tripo uses F/L/R/B automatically while all 6 views export for BlenderMCP.'
        );
        body.append(sixTip);
      }

      const expandAllBtn = document.createElement('button');
      expandAllBtn.type = 'button';
      expandAllBtn.className = 'ng-btn cyan';
      expandAllBtn.dataset.allowWhenLocked = '1';
      expandAllBtn.dataset.compactKeep = '1';
      expandAllBtn.style.justifyContent = 'center';
      expandAllBtn.textContent = tr(
        `🔍 同屏展开${['三','四','五','六'][keys.length - 3]}视图对比 (${loadedViewCount}/${keys.length})`,
        `🔍 Inspect All ${keys.length} Views (${loadedViewCount}/${keys.length})`
      );
      expandAllBtn.onclick = () => openMultiViewInspector(node.id, null);

      const isWholeBlueprint = node.type === 'balance_views' && isUpstreamWholeViewsNode(g, node.id);
      const vaCtrlRow = document.createElement('div');
      vaCtrlRow.className = 'ng-row2';
      if (isWholeBlueprint) vaCtrlRow.dataset.compactKeep = '1';
      else vaCtrlRow.dataset.compactHide = '1';
      const vaEnableField = document.createElement('label');
      vaEnableField.className = 'ng-field';
      vaEnableField.innerHTML = `<span>${isWholeBlueprint ? tr('整机正交评分', 'Whole-model audit') : tr('多视对齐打分', 'Views Align Audit')}</span><select class="ng-views-audit-select">
        <option value="on">${isWholeBlueprint ? tr('开启（拆件前评分）', 'Before split') : tr('开启 (达标解锁建模)', 'Enabled')}</option>
        <option value="off">${tr('关闭', 'Disabled')}</option>
      </select>`;
      const vaEnableSel = vaEnableField.querySelector('select');
      vaEnableSel.value = node.params?.enableViewsAudit ? 'on' : 'off';
      vaEnableSel.onchange = () => {
        node.params.enableViewsAudit = vaEnableSel.value === 'on';
        hooks.changed();
        render();
      };
      const vaThrField = document.createElement('label');
      vaThrField.className = 'ng-field';
      vaThrField.innerHTML = `<span>${tr('多视及格分 (%)', 'Pass Threshold (%)')}</span>`;
      const vaThrInput = document.createElement('input');
      vaThrInput.type = 'number';
      vaThrInput.className = 'ng-input';
      vaThrInput.min = '60';
      vaThrInput.max = '98';
      vaThrInput.value = String(node.params?.viewsThreshold ?? 85);
      vaThrInput.onchange = () => {
        node.params.viewsThreshold = Math.max(60, Math.min(98, Math.round(Number(vaThrInput.value) || 85)));
        vaThrInput.value = String(node.params.viewsThreshold);
        hooks.changed();
        render();
      };
      vaThrField.append(vaThrInput);
      vaCtrlRow.append(vaEnableField, vaThrField);
      body.append(vaCtrlRow);

      const actRow = document.createElement('div');
      actRow.style.cssText = 'display:grid;grid-template-columns:1fr auto;gap:6px';

      const singleReqBtn = document.createElement('button');
      singleReqBtn.type = 'button';
      singleReqBtn.className = 'ng-btn ng-single-req-btn';
      singleReqBtn.dataset.allowWhenLocked = '1';
      singleReqBtn.style.justifyContent = 'center';
      singleReqBtn.disabled = Boolean(hooks.session?.()?.isRequestingViews?.());
      singleReqBtn.textContent = tr('🧠 AI 生成视图', '🧠 AI Generate Views');
      singleReqBtn.title = tr('通过 AI 助手生成当前节点的多角度正交视图', 'Generate multi-angle orthographic views for this node via AI assistant');
      singleReqBtn.onclick = () => hooks.runAgyMaster?.({intentStage: 'views', targetNodeIds: [node.id]});

      const exportNodeBtn = document.createElement('button');
      exportNodeBtn.type = 'button';
      exportNodeBtn.className = 'ng-btn violet ng-export-node-views-btn';
      exportNodeBtn.dataset.allowWhenLocked = '1';
      exportNodeBtn.style.justifyContent = 'center';
      exportNodeBtn.disabled = loadedViewCount === 0;
      exportNodeBtn.textContent = tr('📤 导出视图', '📤 Export');
      exportNodeBtn.title = loadedViewCount > 0
        ? tr(`打包导出当前节点的 ${loadedViewCount} 张视图 (.zip)`, `Export ${loadedViewCount} views of this node (.zip)`)
        : tr('尚未上传或生成视图图片', 'No views generated yet');
      exportNodeBtn.onclick = () => exportViewNodesZip([node.id]);

      actRow.append(singleReqBtn, exportNodeBtn);
      body.append(expandAllBtn, actRow);

      const allViewsLoaded = loadedViewCount >= keys.length;
      if ((allViewsLoaded || isWholeBlueprint) && (node.params?.enableViewsAudit || node.data?.viewsAudit)) {
        const va = node.data?.viewsAudit;
        const vaFresh = viewsAuditFresh(node, g);
        if (va && vaFresh) {
          const auditBox = document.createElement('div');
          const passed = viewsAuditPassed(node, g);
          auditBox.className = `ng-views-audit-box ng-scorer-gauge ${passed ? 'pass' : 'fail'}`;
          auditBox.dataset.compactKeep = '1';
          const thrVal = auditTarget(node.params?.viewsThreshold);
          const pct = va.score != null ? Math.max(0, Math.min(100, Number(va.score))) : 0;
          const tag = va.hasFatalMisalignment
            ? tr('镜像/3D错位封顶', 'Fatal Misaligned')
            : passed
              ? tr('多视对齐通过 ✓', 'Views Aligned ✓')
              : tr('多视待重修', 'Needs View Fix');
          auditBox.innerHTML = `
            <div class="ng-scorer-gauge-top">
              <span class="ng-scorer-stage-tag">${tag}</span>
              <strong class="ng-scorer-big">${va.score ?? '--'}%</strong>
              <span class="ng-scorer-target">≥ ${thrVal}%</span>
            </div>
            <div class="ng-scorer-bar-track">
              <div class="ng-scorer-bar-fill" style="width:${pct}%"></div>
              <div class="ng-scorer-bar-marker" style="left:${Math.min(100, thrVal)}%"></div>
            </div>
          `;
          const mPills = document.createElement('div');
          mPills.className = 'ng-scorer-metrics';
          if (va.dimensionScores?.whole_model_consistency != null) {
            const match = document.createElement('span');
            match.textContent = `${tr('整机一致性', 'Whole-model match')}: ${va.dimensionScores.whole_model_consistency}%`;
            mPills.append(match);
          }
          if (va.quantScore != null) {
            const qp = document.createElement('span');
            qp.textContent = `Quant:${va.quantScore}%`;
            mPills.append(qp);
          }
          if (Array.isArray(va.repairViews) && va.repairViews.length) {
            const rp = document.createElement('span');
            rp.textContent = `修:${va.repairViews.join(',')}`;
            mPills.append(rp);
          }
          for (const d of (va.defects || []).slice(0, 2)) {
            const sp = document.createElement('span');
            sp.textContent = d.code || 'DEFECT';
            sp.title = d.cause || '';
            mPills.append(sp);
          }
          if (mPills.childNodes.length) auditBox.append(mPills);

          const boardUrl = fileUrl(va.boardImage);
          if (boardUrl) {
            const thumb = document.createElement('div');
            thumb.className = 'ng-scorer-board-thumb';
            thumb.dataset.compactKeep = '1';
            const img = document.createElement('img');
            img.src = boardUrl;
            img.alt = 'Views Audit Board';
            img.decoding = 'async';
            const cap = document.createElement('span');
            cap.textContent = tr('🔍 查看多视对齐诊断板与分项评分', '🔍 Inspect alignment board and scores');
            thumb.append(img, cap);
            thumb.onclick = () => openViewsAuditModal(node.id);
            auditBox.append(thumb);
          }
          body.append(auditBox);
        }

        const scoreViewsBtn = document.createElement('button');
        scoreViewsBtn.type = 'button';
        scoreViewsBtn.className = 'ng-btn cyan ng-single-req-btn';
        scoreViewsBtn.dataset.allowWhenLocked = '1';
        scoreViewsBtn.dataset.compactKeep = '1';
        scoreViewsBtn.style.justifyContent = 'center';
        scoreViewsBtn.disabled = !allViewsLoaded || Boolean(hooks.session?.()?.isRequestingViews?.());
        scoreViewsBtn.textContent = !allViewsLoaded
          ? tr(`整机评分 · 等待视图 (${loadedViewCount}/${keys.length})`, `Whole-model audit · Waiting (${loadedViewCount}/${keys.length})`)
          : isWholeBlueprint
            ? (vaFresh ? tr('🎯 重新评分：整机正交多视图', '🎯 Re-score whole-model views') : tr('🎯 整机正交多视图评分', '🎯 Score whole-model views'))
            : tr('🎯 AI 多视结构打分', '🎯 AI Views Audit');
        scoreViewsBtn.onclick = () => hooks.runAgyMaster?.({intentStage: 'scoring', targetNodeIds: [node.id]});
        body.append(scoreViewsBtn);

        if (node.type === 'part_views') {
          const isConf = Boolean(node.data?.confirmed);
          const bypassBtn = document.createElement('button');
          bypassBtn.type = 'button';
          bypassBtn.className = 'ng-btn ' + (isConf ? 'emerald' : 'amber');
          bypassBtn.style.justifyContent = 'center';
          bypassBtn.textContent = isConf
            ? tr('✅ 已手动放行建模 · 点击撤回', '✅ Manually Approved · Revoke')
            : tr('✓ 手动放行进入建模（跳过自动审计拦截）', '✓ Manually Approve Views for Modeling');
          bypassBtn.onclick = () => {
            if (isNodeLocked(node.id)) return;
            pushUndo();
            node.data.confirmed = !Boolean(node.data.confirmed);
            hooks.changed();
            render();
          };
          body.append(bypassBtn);
        }
      }

      if (node.type === 'balance_views' && (isUpstreamWholeViewsNode(g, node.id) || node.params?.requireConfirm)) {
        const loadedAll = loadedViewCount >= keys.length;
        const isConfirmed = Boolean(node.data?.confirmed);
        const confirmBalBtn = document.createElement('button');
        confirmBalBtn.type = 'button';
        confirmBalBtn.className = 'ng-btn ng-confirm-design-btn ' + (isConfirmed ? 'emerald' : 'amber');
        confirmBalBtn.dataset.compactKeep = '1';
        confirmBalBtn.style.justifyContent = 'center';
        confirmBalBtn.disabled = !loadedAll;
        confirmBalBtn.textContent = isConfirmed
          ? tr('✅ 整机视图已确认定稿 · 下游自动拆件已解锁（点击撤回）', '✅ Confirmed Whole-Views · Auto-Split Unlocked (Revoke)')
          : loadedAll
            ? node.params?.enableViewsAudit && !viewsAuditPassed(node, g)
              ? tr('手动定稿（跳过未通过的整机评分）', 'Approve manually without a passing audit')
              : tr('✓ 确认整机多视图定稿（解锁下游自动拆件）', '✓ Confirm Whole-Model Views (Unlock Auto-Split)')
            : tr('⏳ 待生成全部整机视图后确认定稿', '⏳ Generate All Whole Views Before Confirm');
        confirmBalBtn.onclick = () => {
          if (!loadedAll || isNodeLocked(node.id)) return;
          pushUndo();
          node.params.requireConfirm = true;
          node.data.confirmed = !Boolean(node.data.confirmed);
          hooks.changed();
          render();
          hooks.toast(
            node.data.confirmed
              ? tr('✅ 整机正交多视图已定稿，下游自动拆件 BOM 已解锁！', '✅ Whole-model views confirmed — Auto-Split BOM unlocked!')
              : tr('↩ 已撤回整机视图定稿，可继续微调正交图', '↩ Whole-model view confirmation revoked')
          );
        };
        body.append(confirmBalBtn);
      }

      if (isNodeLocked(node.id)) {
        const unlockNodeBtn = document.createElement('button');
        unlockNodeBtn.type = 'button';
        unlockNodeBtn.className = 'ng-btn danger ng-unlock-node-btn';
        unlockNodeBtn.dataset.allowWhenLocked = '1';
        unlockNodeBtn.style.justifyContent = 'center';
        unlockNodeBtn.textContent = tr('🔓 解锁此节点（允许修改与上传）', '🔓 Unlock This Node');
        unlockNodeBtn.onclick = () => void unlockSpecificNodes([node.id]);
        body.append(unlockNodeBtn);
      }
      return body;
    }

    if (node.type === 'blender_model') {
      const stage = BLENDER_MODEL_STAGES.includes(node.params?.stage) ? node.params.stage : 'clay';
      const completed = node.data?.completedStages || {};
      const useClayAsm = shouldUseClayAssemblyStage(g, node);

      // 4-Stage Stepper Bar: [1.白模] -> [2.白模拼接] -> [3.分件上色] -> [4.材质]
      const stepper = document.createElement('div');
      stepper.className = `ng-stage-stepper${useClayAsm ? ' cols-4' : ''}`;
      stepper.dataset.compactKeep = '1';
      const stageMeta = useClayAsm
        ? [
            ['clay', tr('1.白模', '1.Clay')],
            ['clay_assembly', tr('2.白模拼接', '2.ClayFit')],
            ['coloring', tr('3.分件上色', '3.Color')],
            ['material', tr('4.材质', '4.Mat')],
          ]
        : [
            ['clay', tr('1.白模', '1.Clay')],
            ['coloring', tr('2.分件上色', '2.Color')],
            ['material', tr('3.材质', '3.Mat')],
          ];
      stageMeta.forEach(([sKey, sLbl]) => {
        const btn = document.createElement('button');
        btn.type = 'button';
        btn.className = 'ng-stage-step' + (stage === sKey ? ' active' : '');
        btn.dataset.stage = sKey;
        btn.dataset.label = sLbl;
        btn.title = sKey === 'clay'
          ? tr('阶段 1：单件白模（纯几何结构 + V2 红橙双框打分）', 'Stage 1: Per-Part Clay White-Mesh (V2 Structure Audit)')
          : sKey === 'clay_assembly'
            ? tr('阶段 2：白模预拼接对位（多部件拼装校准比例与防穿模，保持分件不合并）', 'Stage 2: Non-Merging Multi-Part Clay Assembly Fit')
            : sKey === 'coloring'
              ? tr('阶段 3：分件独立上色（保持独立分件展开 UV_LookDev + 3D Z-Buffer 反照率投射）', 'Stage 3: Per-Part Coloring (UV_LookDev + 3D Z-Buffer Albedo)')
              : tr('阶段 4：分件材质（风格化 PBR + 0.09m×0.48m 双尺度有色 AO）', 'Stage 4: Per-Part Material (Stylized PBR + Dual-Scale Colored AO)');
        btn.onclick = () => {
          if (isNodeLocked(node.id)) return;
          if (sKey === 'clay_assembly' && !completed.clay) {
            hooks.toast(tr('提示：推荐先在「1.白模」打分达标后再进行白模拼接（已手动切换）', 'Tip: Passing Stage 1 Clay first is recommended (switched manually)'));
          } else if (sKey === 'coloring' && useClayAsm && !completed.clay_assembly) {
            hooks.toast(tr('提示：推荐先确认「2.白模拼接」对位后再进行分件上色（已手动切换，仍保持分件独立上色）', 'Tip: Confirming Stage 2 Clay Fit first is recommended (switched to per-part coloring)'));
          } else if (sKey === 'coloring' && !completed.clay) {
            hooks.toast(tr('提示：推荐先在「1.白模」打分达标后再进入分件上色（已手动切换）', 'Tip: Passing Stage 1 Clay first is recommended (switched manually)'));
          } else if (sKey === 'material' && (!completed.clay || !completed.coloring)) {
            hooks.toast(tr('提示：推荐先完成白模与分件上色达标后再进入材质阶段（已手动切换）', 'Tip: Passing Clay & Coloring first is recommended (switched manually)'));
          }
          node.params.stage = sKey;
          hooks.changed();
          render();
        };
        stepper.append(btn);
      });
      refreshModelSteps(g, node, stepper);
      body.append(stepper);

      const modeRow = document.createElement('div');
      modeRow.className = 'ng-row2';
      const mField = document.createElement('label');
      mField.className = 'ng-field';
      mField.innerHTML = `<span>${tr('BlenderMCP 建模策略', 'Modeling Strategy')}</span><select>
        <option value="procedural_bmesh">${tr('BMesh 硬表面程序化', 'BMesh Hard-Surface')}</option>
        <option value="subd_hard_surface">${tr('SubD 细分硬表面', 'SubD Hard-Surface')}</option>
        <option value="hybrid">${tr('硬表面/有机混合', 'Hybrid Sculpt+BMesh')}</option>
      </select>`;
      const mSel = mField.querySelector('select');
      mSel.value = node.params?.modelingMode || 'procedural_bmesh';
      mSel.onchange = () => { node.params.modelingMode = mSel.value; hooks.changed(); updateStatusesOnly(); };

      const subField = document.createElement('label');
      subField.className = 'ng-field';
      subField.innerHTML = `<span>${tr('细分 / 倒角', 'Subdiv / Bevel')}</span><select>
        <option value="2">SubD 2 · 0.004m</option>
        <option value="1">SubD 1 · 0.003m</option>
        <option value="3">SubD 3 · 0.006m</option>
        <option value="0">Raw BMesh · 0.002m</option>
      </select>`;
      const subSel = subField.querySelector('select');
      subSel.value = String(node.params?.subdivLevels ?? 2);
      subSel.onchange = () => {
        const lv = Number(subSel.value);
        node.params.subdivLevels = lv;
        node.params.bevelWidth = lv === 3 ? 0.006 : lv === 2 ? 0.004 : lv === 1 ? 0.003 : 0.002;
        hooks.changed();
        updateStatusesOnly();
      };
      modeRow.append(mField, subField);
      body.append(modeRow);

      const flagRow = document.createElement('div');
      flagRow.style.cssText = 'display:flex;flex-wrap:wrap;gap:8px;font-size:11px;color:#cbd5e1';
      const mkChk = (label, key, defVal, rerender = false) => {
        const l = document.createElement('label');
        l.style.cssText = 'display:inline-flex;align-items:center;gap:4px;cursor:pointer';
        const c = document.createElement('input');
        c.type = 'checkbox';
        c.checked = node.params?.[key] !== undefined ? Boolean(node.params[key]) : defVal;
        c.onchange = () => {
          node.params[key] = c.checked;
          if (key === 'enableClayAssembly' && !c.checked && node.params.stage === 'clay_assembly') {
            node.params.stage = 'coloring';
          }
          hooks.changed();
          if (rerender) render();
          else updateStatusesOnly();
        };
        l.append(c, label);
        return l;
      };
      flagRow.append(
        mkChk(tr('白模拼接阶段', 'Clay Fit Stage'), 'enableClayAssembly', useClayAsm, true),
        mkChk(tr('X轴对称', 'Symmetry X'), 'symmetryX', false),
        mkChk(tr('残差上色', 'Z-Buf Albedo'), 'residualProjection', true),
        mkChk(tr('双尺度有色AO', 'Dual-Scale AO'), 'dualScaleAo', true)
      );
      body.append(flagRow);

      const noteField = document.createElement('label');
      noteField.className = 'ng-field';
      noteField.innerHTML = `<span>${tr('建模/材质补充指令（可选）', 'Modeling / Look-Dev Note')}</span>`;
      const noteInp = document.createElement('input');
      noteInp.className = 'ng-input';
      noteInp.value = node.params?.modelingNote || '';
      noteInp.placeholder = tr('如：金属边缘加锋利倒角、握柄缠布做哑光高粗糙度', 'e.g. Crisp chamfered bevels, matte fabric wrap');
      noteInp.onchange = () => { node.params.modelingNote = noteInp.value.trim(); hooks.changed(); };
      noteField.append(noteInp);
      body.append(noteField);

      const cands = node.data?.candidates || [];
      const previewBtn = document.createElement('button');
      previewBtn.type = 'button';
      previewBtn.className = `ng-btn ${cands.length ? 'cyan' : 'subtle'} ng-open-part-preview-btn`;
      previewBtn.dataset.compactKeep = '1';
      previewBtn.dataset.allowWhenLocked = '1';
      previewBtn.style.justifyContent = 'center';
      previewBtn.textContent = cands.length
        ? tr(`🗿 展开预览：视图 + 3D 白模 (${cands.length} 候选)`, `🗿 Preview Views + 3D Clay (${cands.length})`)
        : tr('🗿 展开预览：视图 + 3D 白模（预检）', '🗿 Preview Views + 3D Clay');
      previewBtn.title = tr('无需先接入合体节点：立即同屏展开 2D 参考视图与单件 3D 白模/原材质/线框（按需渲染，零后台占用）', 'Open side-by-side 2D views & 3D clay preview without assembly (on-demand rendering)');
      previewBtn.onclick = () => partModelPreview?.open(node.id);
      body.append(previewBtn);

      if (cands.length && hooks.exportNodeCandidate) {
        body.append(createNodeExportRow(node.id));
      }

      if (stage === 'clay_assembly') {
        const fitRow = document.createElement('div');
        fitRow.style.cssText = 'display:grid;grid-template-columns:1fr 1fr;gap:5px';
        fitRow.dataset.compactKeep = '1';

        const vpFitBtn = document.createElement('button');
        vpFitBtn.type = 'button';
        vpFitBtn.className = 'ng-btn cyan ng-open-clay-assembly-vp-btn';
        vpFitBtn.dataset.allowWhenLocked = '1';
        vpFitBtn.style.justifyContent = 'center';
        vpFitBtn.textContent = tr('🗿 3D 白模拼接', '🗿 3D Clay Fit');
        vpFitBtn.title = tr('在 3D 视口以分件识别色/纯白模检视全部件拼接对位（不合并网格）', 'Open 3D Viewport in Clay/Part-ID mode to check multi-part fit');
        vpFitBtn.onclick = () => {
          setWorkspaceMode('viewport');
          window.dispatchEvent(new CustomEvent('morphogem-open-clay-assembly-vp', {detail: {shading: 'part_clay'}}));
        };

        const doneFitBtn = document.createElement('button');
        doneFitBtn.type = 'button';
        doneFitBtn.className = 'ng-btn emerald ng-confirm-clay-assembly-btn';
        doneFitBtn.style.justifyContent = 'center';
        doneFitBtn.textContent = tr('✓ 确认→分件上色', '✓ Confirm→Color');
        doneFitBtn.title = tr('确认白模拼接对位并保持分件独立进入「3.分件上色」', 'Confirm clay fit and unlock Stage 3 Per-Part Coloring');
        doneFitBtn.onclick = () => {
          if (isNodeLocked(node.id)) return;
          pushUndo();
          confirmClayAssemblyAndAdvanceToColoring(g, [node.id], {allowWithoutMesh: true});
          hooks.changed();
          render();
          hooks.toast(tr('✓ 白模拼接已确认！该部件保持独立分件，已进入「3.分件上色」阶段！', '✓ Clay fit confirmed! Advanced to Stage 3 Per-Part Coloring!'));
        };
        fitRow.append(vpFitBtn, doneFitBtn);
        body.append(fitRow);
      }

      const reqBtn = document.createElement('button');
      reqBtn.type = 'button';
      reqBtn.className = 'ng-btn primary ng-single-req-btn';
      reqBtn.dataset.allowWhenLocked = '1';
      reqBtn.dataset.compactKeep = '1';
      reqBtn.style.justifyContent = 'center';
      const isUvStage = stage === 'coloring' || stage === 'material';
      reqBtn.disabled = Boolean(hooks.session?.()?.isRequestingViews?.());
      reqBtn.textContent = stage === 'clay_assembly'
        ? tr('🧠 AI 白模预拼接', '🧠 AI Clay Assembly')
        : isUvStage
          ? tr('🧠 AI 上色展UV', '🧠 AI UV & Coloring')
          : tr('🧠 AI 生成白模', '🧠 AI Clay Model');
      reqBtn.onclick = () => hooks.runAgyMaster?.({intentStage: isUvStage ? 'uv_coloring' : 'clay', targetNodeIds: [node.id]});
      body.append(reqBtn);

      if (isUvStage) {
        const localLookRow = document.createElement('div');
        localLookRow.style.cssText = 'display:grid;grid-template-columns:1fr 1fr;gap:5px';
        localLookRow.dataset.compactKeep = '1';
        const localUvBtn = document.createElement('button');
        localUvBtn.type = 'button';
        localUvBtn.className = 'ng-btn cyan';
        localUvBtn.style.justifyContent = 'center';
        localUvBtn.disabled = !(cands.length > 0);
        localUvBtn.textContent = tr('🎨 本地展UV+投影上色', '🎨 Local UV & Color');
        localUvBtn.title = tr('直接在软件内调用本机 Blender 执行 UV 展开与 3D Z-Buffer 四视图投影烘焙', 'Run native UV unwrap & 4-view Z-buffer projection directly in local Blender');
        localUvBtn.onclick = () => void hooks.runLocalUvColoring?.(node.id);

        const localPbrBtn = document.createElement('button');
        localPbrBtn.type = 'button';
        localPbrBtn.className = 'ng-btn emerald';
        localPbrBtn.style.justifyContent = 'center';
        localPbrBtn.disabled = !(cands.length > 0);
        localPbrBtn.textContent = tr('✨ 本地 Dual-Scale PBR', '✨ Local Dual-Scale PBR');
        localPbrBtn.title = tr('直接在软件内调用本机 Blender 升级双尺度 AO + PBR 材质', 'Upgrade Dual-Scale Colored AO + PBR materials directly in local Blender');
        localPbrBtn.onclick = () => void hooks.runLocalPbrMaterial?.(node.id);

        localLookRow.append(localUvBtn, localPbrBtn);
        body.append(localLookRow);
      }

      if (isNodeLocked(node.id)) {
        const unlockBtn = document.createElement('button');
        unlockBtn.type = 'button';
        unlockBtn.className = 'ng-btn danger ng-unlock-node-btn';
        unlockBtn.dataset.allowWhenLocked = '1';
        unlockBtn.style.justifyContent = 'center';
        unlockBtn.textContent = tr('🔓 解锁此节点', '🔓 Unlock Node');
        unlockBtn.onclick = () => void unlockSpecificNodes([node.id]);
        body.append(unlockBtn);
      }
      return body;
    }

    if (node.type === 'model_scorer') {
      const upModel = resolveUpstreamMeshNode(g, node.id);
      const curScore = node.data?.currentScore;
      // Auto-advance moves the model, not the score or its diagnostic board.
      const modelStage = upModel?.params?.stage || (upModel?.type === 'clay_assembly' ? 'clay_assembly' : 'clay');
      const activeStage = curScore == null ? modelStage : node.data?.evaluatedStage || 'clay';

      // Target Score Threshold Slider + Number Input
      const thrField = document.createElement('div');
      thrField.className = 'ng-field';
      thrField.innerHTML = `<div style="display:flex;justify-content:space-between;align-items:center"><span>${node.params?.usePerStageThresholds ? tr('全局备用阈值', 'Global fallback threshold') : tr('目标达标分数阈值（未达标自动循环修补）', 'Target Score Threshold (Auto-Iterate Until Reached)')}</span><strong style="color:#fbbf24">${node.params?.targetScore ?? 88}%</strong></div>`;
      const thrValEl = thrField.querySelector('strong');
      const thrRow = document.createElement('div');
      thrRow.style.cssText = 'display:grid;grid-template-columns:1fr 62px;gap:6px;align-items:center';
      const thrSlider = document.createElement('input');
      thrSlider.type = 'range';
      thrSlider.min = '60';
      thrSlider.max = '98';
      thrSlider.step = '1';
      thrSlider.value = String(node.params?.targetScore ?? 88);
      const thrNum = document.createElement('input');
      thrNum.type = 'number';
      thrNum.className = 'ng-input ng-scorer-threshold-input';
      thrNum.min = '60';
      thrNum.max = '98';
      thrNum.value = String(node.params?.targetScore ?? 88);
      const syncThr = rawVal => {
        const v = Math.max(60, Math.min(98, Math.round(Number(rawVal) || 88)));
        node.params.targetScore = v;
        thrSlider.value = String(v);
        thrNum.value = String(v);
        thrValEl.textContent = `${v}%`;
        hooks.changed();
        refreshGauge();
        updateStatusesOnly();
      };
      thrSlider.oninput = () => syncThr(thrSlider.value);
      thrNum.onchange = () => syncThr(thrNum.value);
      thrRow.append(thrSlider, thrNum);
      thrField.append(thrRow);
      body.append(thrField);

      const iterRow = document.createElement('div');
      iterRow.className = 'ng-row2';
      const iterField = document.createElement('label');
      iterField.className = 'ng-field';
      iterField.innerHTML = `<span>${tr('最大迭代轮数', 'Max Iterations')}</span>`;
      const iterInp = document.createElement('input');
      iterInp.type = 'number';
      iterInp.className = 'ng-input';
      iterInp.min = '1';
      iterInp.max = '12';
      iterInp.value = String(node.params?.maxIterations ?? 5);
      iterInp.onchange = () => {
        node.params.maxIterations = Math.max(1, Math.min(12, Math.round(Number(iterInp.value) || 5)));
        iterInp.value = String(node.params.maxIterations);
        hooks.changed();
      };
      iterField.append(iterInp);

      const advWrap = document.createElement('label');
      advWrap.style.cssText = 'display:flex;align-items:center;gap:5px;font-size:11px;color:#cbd5e1;padding-top:16px;cursor:pointer';
      const advChk = document.createElement('input');
      advChk.type = 'checkbox';
      advChk.checked = node.params?.autoAdvanceStage !== false;
      advChk.onchange = () => { node.params.autoAdvanceStage = advChk.checked; hooks.changed(); };
      advWrap.append(advChk, tr('达标自动晋级下阶段', 'Auto-Advance Stage'));
      iterRow.append(iterField, advWrap);
      body.append(iterRow);

      // Optional per-stage threshold overrides
      const perStgLbl = document.createElement('label');
      perStgLbl.style.cssText = 'display:inline-flex;align-items:center;gap:5px;font-size:11px;color:#94a3b8;cursor:pointer';
      const perStgChk = document.createElement('input');
      perStgChk.type = 'checkbox';
      perStgChk.checked = Boolean(node.params?.usePerStageThresholds);
      perStgChk.onchange = () => {
        node.params.usePerStageThresholds = perStgChk.checked;
        hooks.changed();
        render();
      };
      perStgLbl.append(perStgChk, tr('启用分阶段独立阈值（白模 / 上色 / 材质）', 'Per-stage custom thresholds (Clay / Color / Mat)'));
      body.append(perStgLbl);

      if (node.params?.usePerStageThresholds) {
        const pRow = document.createElement('div');
        pRow.style.cssText = 'display:grid;grid-template-columns:repeat(3,1fr);gap:5px';
        for (const [pk, plbl, pdef] of [
          ['clayThreshold', tr('白模%', 'Clay%'), 88],
          ['coloringThreshold', tr('上色%', 'Color%'), 86],
          ['materialThreshold', tr('材质%', 'Mat%'), 88],
        ]) {
          const pf = document.createElement('label');
          pf.className = 'ng-field';
          pf.innerHTML = `<span>${plbl}</span>`;
          const pi = document.createElement('input');
          pi.type = 'number';
          pi.className = 'ng-input';
          pi.min = '60';
          pi.max = '98';
          pi.value = String(effectiveThresholdForStage(node, pk.replace('Threshold', '')));
          pi.onchange = () => {
            node.params[pk] = Math.max(60, Math.min(98, Math.round(Number(pi.value) || pdef)));
            pi.value = String(node.params[pk]);
            hooks.changed();
            refreshGauge();
            updateStatusesOnly();
          };
          pf.append(pi);
          pRow.append(pf);
        }
        body.append(pRow);
      }

      // Live Score Gauge Card
      const gauge = document.createElement('div');
      gauge.dataset.compactKeep = '1';
      const stgName = scoreStageLabel(activeStage);
      const pctBar = curScore != null ? Math.max(0, Math.min(100, Number(curScore))) : 0;
      gauge.innerHTML = `
        <div class="ng-scorer-gauge-top">
          <span class="ng-scorer-stage-tag">${stgName} · R${node.data?.iteration || 0}</span>
          <strong class="ng-scorer-big">${curScore != null ? `${curScore}%` : '--%'}</strong>
          <span class="ng-scorer-target"></span>
        </div>
        <div class="ng-scorer-bar-track">
          <div class="ng-scorer-bar-fill" style="width:${pctBar}%"></div>
          <div class="ng-scorer-bar-marker"></div>
        </div>
        <div class="ng-scorer-history"></div>
      `;
      // Keep the slider mounted while dragging.
      function refreshGauge() {
        const target = effectiveThresholdForStage(node, activeStage);
        const passed = scorerPassed(node, g);
        gauge.className = `ng-scorer-gauge ${curScore == null ? 'idle' : passed ? 'pass' : 'fail'}`;
        gauge.querySelector('.ng-scorer-target').textContent = `${tr('目标', 'Target')} ≥ ${target}%`;
        gauge.querySelector('.ng-scorer-bar-marker').style.left = `${target}%`;
        const notes = [];
        if (scorerAllStagesPassed(node, g)) notes.push(tr('全部阶段已通过 ✓', 'All stages passed ✓'));
        else if (curScore != null && !passed) notes.push(tr('未通过 · 待复核', 'Not passed · Review required'));
        if (upModel && modelStage !== activeStage) {
          notes.push(`${tr('当前模型', 'Current model')}: ${scoreStageLabel(modelStage)} ≥ ${effectiveThresholdForStage(node, modelStage)}%`);
        }
        gauge.querySelector('.ng-scorer-history').textContent = notes.join(' · ');
      }
      refreshGauge();
      const metrics = node.data?.metrics;
      if (metrics && typeof metrics === 'object') {
        const mPills = document.createElement('div');
        mPills.className = 'ng-scorer-metrics';
        const showKeys = activeStage === 'clay' || activeStage === 'clay_assembly'
          ? [['sil_pct', '轮廓'], ['caliper_16_pct', '卡尺'], ['struct_edge_pct', '棱线'], ['surface_shading_pct', '曲率']]
          : [['sil_pct', '轮廓'], ['col_pct', '色彩'], ['mean_delta_e', 'ΔE'], ['spec_pct', '高光'], ['bump_pct', '凹凸']];
        for (const [mk, ml] of showKeys) {
          if (metrics[mk] == null) continue;
          const sp = document.createElement('span');
          sp.textContent = `${ml}:${metrics[mk]}`;
          mPills.append(sp);
        }
        gauge.append(mPills);
      }
      const hist = Array.isArray(node.data?.history) ? node.data.history : [];
      if (hist.length > 0) {
        const hLine = document.createElement('div');
        hLine.className = 'ng-scorer-history';
        hLine.textContent = hist.slice(-4).map(h => `R${h.iteration}(${scoreStageLabel(h.stage)}):${h.score}%${h.passed ? '✓' : ''}`).join(' → ');
        gauge.append(hLine);
      }
      body.append(gauge);

      // 4-Column Visual Diagnostic Board Thumbnail (click to open Lightbox)
      const boardUrl = fileUrl(node.data?.boardImage);
      if (boardUrl) {
        const thumbWrap = document.createElement('div');
        thumbWrap.className = 'ng-scorer-board-thumb';
        thumbWrap.dataset.compactKeep = '1';
        thumbWrap.title = tr('点击展开高清 4 列三维打分诊断看板与红/橙框缺陷清单', 'Click to open full 4-column 3D Audit Board & defect list');
        const img = document.createElement('img');
        img.src = boardUrl;
        img.alt = '3D Audit Board';
        img.decoding = 'async';
        const cap = document.createElement('span');
        cap.textContent = tr('🔍 点击放大查看 4 列打分诊断看板', '🔍 Expand 4-Column Audit Board');
        thumbWrap.append(img, cap);
        thumbWrap.onclick = () => openScorerAuditModal(node.id);
        body.append(thumbWrap);
      }

      const previewBtn = document.createElement('button');
      previewBtn.type = 'button';
      previewBtn.className = `ng-btn ${upModel?.data?.candidates?.length ? 'cyan' : 'subtle'} ng-open-part-preview-btn`;
      previewBtn.dataset.compactKeep = '1';
      previewBtn.dataset.allowWhenLocked = '1';
      previewBtn.style.justifyContent = 'center';
      previewBtn.textContent = tr('🗿 展开预览：视图 + 3D 白模', '🗿 Preview Views + 3D Clay');
      previewBtn.title = tr('无需组装：立即展开上游参考视图与 3D 白模/材质同屏对照检视', 'Inspect 2D reference views & 3D clay/textured model side-by-side before assembly');
      previewBtn.onclick = () => partModelPreview?.open(node.id);
      body.append(previewBtn);

      if (upModel?.data?.candidates?.length && hooks.exportNodeCandidate) {
        body.append(createNodeExportRow(upModel.id));
      }

      const btnRow = document.createElement('div');
      btnRow.style.cssText = 'display:grid;grid-template-columns:1fr 1fr;gap:5px';
      btnRow.dataset.compactKeep = '1';
      const localBtn = document.createElement('button');
      localBtn.type = 'button';
      localBtn.className = 'ng-btn emerald ng-run-local-scorer-btn';
      localBtn.style.justifyContent = 'center';
      localBtn.disabled = !(upModel?.data?.candidates?.length > 0);
      localBtn.textContent = tr('🎯 本机渲染打分', '🎯 Score Locally');
      localBtn.title = tr('直接调用本机 Blender 与 V2/5D 打分器评测当前模型并更新诊断看板', 'Render & score locally with Blender + V2/5D scorer');
      localBtn.onclick = () => void hooks.runLocalScorer?.(node.id);

      const loopBtn = document.createElement('button');
      loopBtn.type = 'button';
      loopBtn.className = 'ng-btn primary ng-single-req-btn';
      loopBtn.dataset.allowWhenLocked = '1';
      loopBtn.style.justifyContent = 'center';
      loopBtn.disabled = Boolean(hooks.session?.()?.isRequestingViews?.());
      loopBtn.textContent = tr('🎯 AI 视觉打分', '🎯 AI Visual Score');
      loopBtn.title = tr('执行定量渲染打分与独立视觉审计', 'Run quantitative render scoring & independent visual audit');
      loopBtn.onclick = () => hooks.runAgyMaster?.({intentStage: 'scoring', targetNodeIds: [node.id]});
      btnRow.append(localBtn, loopBtn);
      body.append(btnRow);

      const autoLoopBtn = document.createElement('button');
      autoLoopBtn.type = 'button';
      autoLoopBtn.className = 'ng-btn cyan';
      autoLoopBtn.dataset.allowWhenLocked = '1';
      autoLoopBtn.dataset.compactKeep = '1';
      autoLoopBtn.style.justifyContent = 'center';
      autoLoopBtn.disabled = Boolean(hooks.session?.()?.isRequestingViews?.());
      autoLoopBtn.textContent = tr('🔄 自动迭代直至达标', '🔄 Auto-Iterate Until Passed');
      autoLoopBtn.title = tr('自动建模与独立打分迭代直至达到分数阈值', 'Run autonomous modeling <-> scoring iterations until threshold passes');
      autoLoopBtn.onclick = () => void hooks.runAgyClosedLoop?.(node.id);
      body.append(autoLoopBtn);

      if (node.data?.aiAudit?.summary) {
        const auditBox = document.createElement('div');
        auditBox.className = 'ng-audit-note';
        auditBox.style.cssText = 'font-size:11px;line-height:1.45;padding:6px 8px;border-radius:6px;background:rgba(15,23,42,.75);border:1px solid rgba(56,189,248,.28);color:#bae6fd;word-break:break-word';
        auditBox.textContent = `📝 ${node.data.aiAudit.summary}`;
        body.append(auditBox);
      }

      if (isNodeLocked(node.id)) {
        const unlockBtn = document.createElement('button');
        unlockBtn.type = 'button';
        unlockBtn.className = 'ng-btn danger ng-unlock-node-btn';
        unlockBtn.dataset.allowWhenLocked = '1';
        unlockBtn.style.justifyContent = 'center';
        unlockBtn.textContent = tr('🔓 解锁此节点', '🔓 Unlock Node');
        unlockBtn.onclick = () => void unlockSpecificNodes([node.id]);
        body.append(unlockBtn);
      }
      return body;
    }

    if (node.type === 'tripo_mesh') {
      const qRow = document.createElement('div');
      qRow.className = 'ng-row2';
      const qField = document.createElement('label');
      qField.className = 'ng-field';
      qField.innerHTML = '<span>网格模式</span><select><option value="high">高精度 HD</option><option value="smart">Smart 智能拓扑</option></select>';
      const qSel = qField.querySelector('select');
      qSel.value = node.params.quality || 'high';

      const subField = document.createElement('label');
      subField.className = 'ng-field';
      if (node.params.quality === 'smart') {
        subField.innerHTML = '<span>拓扑形状</span><select><option value="quad">四边面 Quad (≤2.5万)</option><option value="triangle">三角面 Tri (≤5万)</option></select>';
        const sSel = subField.querySelector('select');
        sSel.value = node.params.smartTopology || 'quad';
        sSel.onchange = () => {
          node.params.smartTopology = sSel.value;
          const cap = sSel.value === 'triangle' ? 50000 : 25000;
          if (node.params.polyFaces > cap) node.params.polyFaces = cap;
          hooks.changed();
          render();
        };
      } else {
        subField.innerHTML = '<span>AI 模型</span><select><option value="H3.5">H3.5 (最新旗舰)</option><option value="H3.1">H3.1</option></select>';
        const mSel = subField.querySelector('select');
        mSel.value = node.params.aiModel === 'H3.1' ? 'H3.1' : 'H3.5';
        mSel.onchange = () => { node.params.aiModel = mSel.value; hooks.changed(); updateStatusesOnly(); };
      }

      qSel.onchange = () => {
        node.params.quality = qSel.value;
        if (qSel.value === 'smart') {
          node.params.aiModel = 'P2.0';
          node.params.smartUv ??= true;
          node.params.autoRetexture ??= true;
          node.params.polyFaces = Math.min(node.params.polyFaces || 20000, node.params.smartTopology === 'triangle' ? 50000 : 25000);
        } else {
          node.params.aiModel = 'H3.5';
          if ((node.params.polyFaces || 0) <= 50000) node.params.polyFaces = 2000000;
        }
        hooks.changed();
        render();
      };
      qRow.append(qField, subField);

      const maxFaces = node.params.quality === 'smart'
        ? (node.params.smartTopology === 'triangle' ? 50000 : 25000)
        : 5000000;
      const polyField = document.createElement('div');
      polyField.className = 'ng-field';
      polyField.innerHTML = `<span>目标面数上限 (500 ~ ${maxFaces.toLocaleString()})</span>`;
      const polyInp = document.createElement('input');
      polyInp.type = 'number';
      polyInp.className = 'ng-input';
      polyInp.min = '500';
      polyInp.max = String(maxFaces);
      polyInp.step = node.params.quality === 'smart' ? '500' : '50000';
      polyInp.value = String(node.params.polyFaces || 2000000);
      polyInp.onchange = () => {
        const v = Math.max(500, Math.min(maxFaces, Math.round(Number(polyInp.value) || 20000)));
        node.params.polyFaces = v;
        polyInp.value = String(v);
        hooks.changed();
        render();
      };
      const presets = node.params.quality === 'smart'
        ? [[5000, '5千'], [15000, '1.5万'], [25000, '2.5万'], ...(node.params.smartTopology === 'triangle' ? [[50000, '5万']] : [])]
        : [[300000, '30万'], [1000000, '100万'], [2000000, '200万'], [3000000, '300万'], [5000000, '500万']];
      const pills = document.createElement('div');
      pills.className = 'ng-pills';
      for (const [val, txt] of presets) {
        const b = document.createElement('button');
        b.type = 'button';
        b.className = 'ng-pill' + (node.params.polyFaces === val ? ' active' : '');
        b.textContent = txt;
        b.onclick = () => { node.params.polyFaces = val; hooks.changed(); render(); };
        pills.append(b);
      }
      polyField.append(polyInp, pills);

      let smartPostBox = null;
      const isSmartMode = node.params.quality === 'smart';
      const texEnabled = !isSmartMode || node.params.autoRetexture !== false;

      if (isSmartMode) {
        smartPostBox = document.createElement('div');
        smartPostBox.style.cssText = 'display:flex;flex-direction:column;gap:5px;padding:7px 9px;border-radius:8px;background:rgba(6,182,212,0.10);border:1px solid rgba(56,189,248,0.32)';

        const uvLbl = document.createElement('label');
        uvLbl.style.cssText = 'display:flex;align-items:center;gap:6px;font-size:11.5px;color:#bae6fd;font-weight:600;cursor:pointer';
        const uvChk = document.createElement('input');
        uvChk.type = 'checkbox';
        uvChk.checked = node.params.smartUv !== false;
        uvChk.onchange = () => {
          node.params.smartUv = uvChk.checked;
          hooks.changed();
          updateStatusesOnly();
        };
        uvLbl.append(uvChk, document.createTextNode(tr('重展开 Smart UV（规整低模 UV 岛）', 'Unwrap Smart UV (clean low-poly UVs)')));

        const retexLbl = document.createElement('label');
        retexLbl.style.cssText = 'display:flex;align-items:center;gap:6px;font-size:11.5px;color:#e0f2fe;font-weight:600;cursor:pointer';
        const retexChk = document.createElement('input');
        retexChk.type = 'checkbox';
        retexChk.checked = node.params.autoRetexture !== false;
        retexChk.onchange = () => {
          node.params.autoRetexture = retexChk.checked;
          hooks.changed();
          render();
        };
        retexLbl.append(retexChk, document.createTextNode(tr('四视图自动上色（Retexture 烘焙贴图）', 'Auto 4-View Retexture (bake textures)')));

        smartPostBox.append(uvLbl, retexLbl);
      }

      const tRow = document.createElement('div');
      tRow.className = 'ng-row2';
      const texField = document.createElement('label');
      texField.className = 'ng-field';
      texField.innerHTML = '<span>贴图精度</span><select><option value="4096">4K 标准</option><option value="8192">8K 超清</option></select>';
      const texSel = texField.querySelector('select');
      texSel.value = String(node.params.textureSize || 4096);
      texSel.disabled = !texEnabled;
      texSel.onchange = () => { node.params.textureSize = Number(texSel.value); hooks.changed(); updateStatusesOnly(); };

      const cntField = document.createElement('label');
      cntField.className = 'ng-field';
      cntField.innerHTML = '<span>生成候选数</span><select><option value="1">1 个</option><option value="2">2 个</option><option value="3">3 个</option><option value="4">4 个</option></select>';
      const cntSel = cntField.querySelector('select');
      cntSel.value = String(node.params.candidateCount || 1);
      cntSel.onchange = () => { node.params.candidateCount = Number(cntSel.value); hooks.changed(); updateStatusesOnly(); };
      tRow.append(texField, cntField);

      const lightLabel = document.createElement('label');
      lightLabel.style.cssText = `display:flex;align-items:center;gap:6px;font-size:11.5px;color:#cbd5e1;cursor:pointer;opacity:${texEnabled ? '1' : '0.45'}`;
      const lightChk = document.createElement('input');
      lightChk.type = 'checkbox';
      lightChk.checked = Boolean(node.params.removeLighting);
      lightChk.disabled = !texEnabled;
      lightChk.onchange = () => { node.params.removeLighting = lightChk.checked; hooks.changed(); updateStatusesOnly(); };
      lightLabel.append(lightChk, document.createTextNode('去除烘焙高光与阴影（适合二次元/MToon）'));

      body.append(qRow, polyField);
      if (smartPostBox) body.append(smartPostBox);
      body.append(tRow, lightLabel);

      if (Array.isArray(node.data?.candidates) && node.data.candidates.length > 1) {
        const candRow = document.createElement('div');
        candRow.className = 'ng-pills';
        node.data.candidates.forEach((c, idx) => {
          const b = document.createElement('button');
          b.type = 'button';
          const isSel = (node.data.selectedId || node.data.candidates[0].id) === c.id;
          b.className = 'ng-pill' + (isSel ? ' active' : '');
          b.textContent = `采用候选 ${idx + 1}`;
          b.onclick = () => {
            node.data.selectedId = c.id;
            hooks.changed();
            render();
            hooks.syncViewportMeshes?.();
          };
          candRow.append(b);
        });
        body.append(candRow);
      }

      const hasMeshCands = Array.isArray(node.data?.candidates) && node.data.candidates.length > 0;
      const previewBtn = document.createElement('button');
      previewBtn.type = 'button';
      previewBtn.className = `ng-btn ${hasMeshCands ? 'cyan' : 'subtle'} ng-open-part-preview-btn`;
      previewBtn.dataset.compactKeep = '1';
      previewBtn.dataset.allowWhenLocked = '1';
      previewBtn.style.justifyContent = 'center';
      previewBtn.textContent = hasMeshCands
        ? tr(`🗿 展开预览：视图 + 3D 白模 (${node.data.candidates.length} 候选)`, `🗿 Preview Views + 3D Clay (${node.data.candidates.length})`)
        : tr('🗿 展开预览：视图 + 3D 白模', '🗿 Preview Views + 3D Clay');
      previewBtn.title = tr('组装前单件检视：同屏展开上游视图与当前 3D 白模/贴图/线框', 'Inspect upstream views & generated 3D clay/textured mesh before assembly');
      previewBtn.onclick = () => partModelPreview?.open(node.id);
      body.append(previewBtn);

      if (hasMeshCands && hooks.exportNodeCandidate) {
        body.append(createNodeExportRow(node.id));
      }

      const runBtn = document.createElement('button');
      runBtn.type = 'button';
      runBtn.className = 'ng-btn emerald';
      runBtn.dataset.compactKeep = '1';
      runBtn.style.justifyContent = 'center';
      const vEdge = incomingEdges(g, node.id, 'views')[0];
      const pv = vEdge ? getNode(g, vEdge.fromNode) : null;
      const viewsReady = pv && GRAPH_VIEWS_4.every(k => pv.data?.views?.[k]?.sha256);
      const thisTripoBusy = tripoExecutingIds.has(node.id) || isNodeLocked(node.id);
      runBtn.disabled = thisTripoBusy || !viewsReady;
      runBtn.textContent = tripoExecutingIds.has(node.id)
        ? '⏳ Tripo 正在建模中…'
        : node.data?.candidates?.length
          ? '▶ 重新在 Tripo 生成此部件'
          : '▶ 直接在 Tripo 生成此 3D 部件';
      runBtn.onclick = () => void runTripoNodes([node.id]);
      body.append(runBtn);

      const impBtn = document.createElement('button');
      impBtn.type = 'button';
      impBtn.className = 'ng-btn cyan ng-import-tripo-btn';
      impBtn.style.justifyContent = 'center';
      impBtn.disabled = thisTripoBusy;
      impBtn.title = tr(
        '若该部件已在 Tripo 生成完毕，可不重跑、0 积分直接抓取导出并接入此节点',
        'Export an already-generated model directly from Tripo Studio into this node (0 credits)'
      );
      impBtn.textContent = tr('📥 从 Tripo 导入已生成模型（免重跑）', '📥 Import Ready Model from Tripo');
      impBtn.onclick = () => void openImportTripoDialog(node.id);
      body.append(impBtn);
      return body;
    }

    if (node.type === 'tripo_retexture') {
      const optsBox = document.createElement('div');
      optsBox.style.cssText = 'display:flex;flex-direction:column;gap:6px;padding:8px 9px;border-radius:8px;background:rgba(139,92,246,0.10);border:1px solid rgba(167,139,250,0.32)';

      const uvLbl = document.createElement('label');
      uvLbl.style.cssText = 'display:flex;align-items:center;gap:6px;font-size:11.5px;color:#ddd6fe;font-weight:600;cursor:pointer';
      const uvChk = document.createElement('input');
      uvChk.type = 'checkbox';
      uvChk.checked = node.params.smartUv !== false;
      uvChk.onchange = () => { node.params.smartUv = uvChk.checked; hooks.changed(); updateStatusesOnly(); };
      uvLbl.append(uvChk, document.createTextNode(tr('先执行 Smart UV 重展开（≤8万面推荐）', 'Run Smart UV Unwrap first (≤80k faces)')));

      const rtLbl = document.createElement('label');
      rtLbl.style.cssText = 'display:flex;align-items:center;gap:6px;font-size:11.5px;color:#ede9fe;font-weight:600;cursor:pointer';
      const rtChk = document.createElement('input');
      rtChk.type = 'checkbox';
      rtChk.checked = node.params.retexture !== false;
      rtChk.onchange = () => { node.params.retexture = rtChk.checked; hooks.changed(); render(); };
      rtLbl.append(rtChk, document.createTextNode(tr('执行多视图贴图上色（Retexture）', 'Run Multi-View Retexture')));

      optsBox.append(uvLbl, rtLbl);
      body.append(optsBox);

      const needRetex = node.params.retexture !== false;
      if (needRetex) {
        const texField = document.createElement('label');
        texField.className = 'ng-field';
        texField.innerHTML = '<span>上色贴图分辨率</span><select><option value="4096">4K 标准</option><option value="8192">8K 超清</option></select>';
        const texSel = texField.querySelector('select');
        texSel.value = String(node.params.textureSize || 4096);
        texSel.onchange = () => { node.params.textureSize = Number(texSel.value); hooks.changed(); updateStatusesOnly(); };

        const pbrLbl = document.createElement('label');
        pbrLbl.style.cssText = 'display:flex;align-items:center;gap:6px;font-size:11.5px;color:#cbd5e1;cursor:pointer';
        const pbrChk = document.createElement('input');
        pbrChk.type = 'checkbox';
        pbrChk.checked = node.params.pbr !== false;
        pbrChk.onchange = () => { node.params.pbr = pbrChk.checked; hooks.changed(); updateStatusesOnly(); };
        pbrLbl.append(pbrChk, document.createTextNode(tr('生成 PBR 粗糙度/金属度贴图', 'Generate PBR Metallic/Roughness maps')));

        const lightLbl = document.createElement('label');
        lightLbl.style.cssText = 'display:flex;align-items:center;gap:6px;font-size:11.5px;color:#cbd5e1;cursor:pointer';
        const lightChk = document.createElement('input');
        lightChk.type = 'checkbox';
        lightChk.checked = Boolean(node.params.removeLighting);
        lightChk.onchange = () => { node.params.removeLighting = lightChk.checked; hooks.changed(); updateStatusesOnly(); };
        lightLbl.append(lightChk, document.createTextNode(tr('去除烘焙高光与阴影（二次元推荐）', 'Remove Baked Lighting (Anime/Toon)')));

        const pv = resolveUpstreamViewsNode(g, node.id);
        const hint = document.createElement('div');
        hint.style.cssText = 'font-size:11px;color:#94a3b8;line-height:1.4';
        hint.textContent = pv
          ? tr(`参考视图源：${pv.params?.partName || pv.id}`, `Views source: ${pv.params?.partName || pv.id}`)
          : tr('提示：未单独连入四视图时自动继承上游建模节点的四视图', 'Auto-inherits upstream 4-views unless wired');

        body.append(texField, pbrLbl, lightLbl, hint);
      }

      const mEdge = incomingEdges(g, node.id, 'mesh')[0];
      const upMesh = mEdge ? getNode(g, mEdge.fromNode) : null;
      const upReady = Array.isArray(upMesh?.data?.candidates) && upMesh.data.candidates.length > 0;
      const pv = resolveUpstreamViewsNode(g, node.id);
      const viewsReady = pv && GRAPH_VIEWS_4.every(k => pv.data?.views?.[k]?.sha256);
      const canRun = upReady && (!needRetex || viewsReady) && (needRetex || node.params.smartUv !== false);
      const busy = tripoExecutingIds.has(node.id) || isNodeLocked(node.id);

      const hasRetexCands = Array.isArray(node.data?.candidates) && node.data.candidates.length > 0;
      const previewBtn = document.createElement('button');
      previewBtn.type = 'button';
      previewBtn.className = `ng-btn ${hasRetexCands || upReady ? 'cyan' : 'subtle'} ng-open-part-preview-btn`;
      previewBtn.dataset.compactKeep = '1';
      previewBtn.dataset.allowWhenLocked = '1';
      previewBtn.style.justifyContent = 'center';
      previewBtn.textContent = tr('🗿 展开预览：视图 + 3D 白模', '🗿 Preview Views + 3D Clay');
      previewBtn.title = tr('组装前单件检视：同屏展开参考视图与白模/上色贴图', 'Inspect views & 3D clay/textured model before assembly');
      previewBtn.onclick = () => partModelPreview?.open(node.id, {defaultShading: hasRetexCands ? 'textured' : 'clay'});
      body.append(previewBtn);

      if ((hasRetexCands || upReady) && hooks.exportNodeCandidate) {
        body.append(createNodeExportRow(hasRetexCands ? node.id : upMesh.id));
      }

      const runBtn = document.createElement('button');
      runBtn.type = 'button';
      runBtn.className = 'ng-btn violet';
      runBtn.dataset.compactKeep = '1';
      runBtn.style.justifyContent = 'center';
      runBtn.disabled = busy || !canRun;
      runBtn.textContent = tripoExecutingIds.has(node.id)
        ? tr('⏳ 正在重展 UV / 上色…', '⏳ Unwrapping UV / Retexturing...')
        : node.data?.candidates?.length
          ? tr('▶ 重新执行 UV 与上色', '▶ Re-run Smart UV & Retexture')
          : tr('▶ 执行 UV 重展开与上色', '▶ Run Smart UV & Retexture');
      runBtn.onclick = () => void runTripoNodes([node.id]);
      body.append(runBtn);

      const impBtn = document.createElement('button');
      impBtn.type = 'button';
      impBtn.className = 'ng-btn cyan ng-import-tripo-btn';
      impBtn.style.justifyContent = 'center';
      impBtn.disabled = busy;
      impBtn.title = tr(
        '若该部件已在 Tripo 生成完毕，可不重跑、0 积分直接抓取导出并接入此节点',
        'Export an already-generated model directly from Tripo Studio into this node (0 credits)'
      );
      impBtn.textContent = tr('📥 从 Tripo 导入已生成模型（免重跑）', '📥 Import Ready Model from Tripo');
      impBtn.onclick = () => void openImportTripoDialog(node.id);
      body.append(impBtn);
      return body;
    }

    if (node.type === 'model_preview') {
      const upMesh = resolveUpstreamMeshNode(g, node.id);
      const cands = Array.isArray(upMesh?.data?.candidates) ? upMesh.data.candidates : [];
      const pv = resolveUpstreamViewsNode(g, node.id);
      const viewKeys = pv ? getViewKeysForNode(pv) : GRAPH_VIEWS_4;
      const loadedViews = pv?.data?.views
        ? viewKeys.map(k => ({key: k, doc: pv.data.views[k]})).filter(x => x.doc?.path)
        : [];

      // Lightweight pure-DOM 2D view thumbnail strip (zero WebGL on canvas card!)
      const strip = document.createElement('div');
      strip.className = `ng-preview-mini-strip${loadedViews.length > 4 ? ' cols-6' : ''}`;
      strip.dataset.compactKeep = '1';
      if (loadedViews.length) {
        for (const v of loadedViews) {
          const tile = document.createElement('button');
          tile.type = 'button';
          tile.className = 'ng-preview-mini-tile';
          tile.dataset.allowWhenLocked = '1';
          tile.title = tr(`点击以 ${VIEW_LABELS[v.key] || v.key} 视图展开 2D × 3D 白模预览`, `Open 2D × 3D clay preview snapped to ${v.key}`);
          const url = fileUrl(v.doc);
          if (url) {
            const img = document.createElement('img');
            img.src = url;
            img.alt = v.key;
            img.loading = 'lazy';
            img.decoding = 'async';
            tile.append(img);
          }
          const lbl = document.createElement('span');
          lbl.textContent = VIEW_LABELS[v.key] || v.key;
          tile.append(lbl);
          tile.onclick = () => partModelPreview?.open(node.id, {
            defaultShading: node.params?.defaultShading || 'clay',
            camera: v.key,
          });
          strip.append(tile);
        }
      } else {
        const emptyHint = document.createElement('div');
        emptyHint.className = 'ng-preview-mini-empty';
        emptyHint.textContent = tr('连入上游建模节点或视图后自动汇总缩略图（零常驻 GPU 占用）', 'Wire upstream mesh or views to preview (0 idle GPU)');
        strip.append(emptyHint);
      }
      body.append(strip);

      const metaBox = document.createElement('div');
      metaBox.className = 'ng-preview-meta-pill';
      metaBox.dataset.compactKeep = '1';
      const partName = pv?.params?.partName || upMesh?.params?.title || tr('未接入上游部件', 'No upstream part');
      const meshSummary = cands.length
        ? tr(`✓ 3D 模型就绪（${cands.length} 候选）`, `✓ 3D Mesh Ready (${cands.length})`)
        : tr('⏳ 暂无 3D 网格（仍可看 2D 视图）', '⏳ Waiting for 3D mesh');
      metaBox.innerHTML = `<span class="ng-preview-part-name"></span><span class="ng-preview-mesh-tag${cands.length ? ' ready' : ''}"></span>`;
      metaBox.querySelector('.ng-preview-part-name').textContent = partName;
      metaBox.querySelector('.ng-preview-mesh-tag').textContent = meshSummary;
      body.append(metaBox);
      const audits = cands.find(c => c.id === upMesh?.data?.selectedId)?.reviewImages;
      if (upMesh?.data?.agentAsset && audits?.length) {
        const inspect = document.createElement('button');
        inspect.type = 'button';
        inspect.className = 'ng-btn violet';
        inspect.dataset.compactKeep = inspect.dataset.allowWhenLocked = '1';
        inspect.textContent = tr('局部结构与色差对照', 'Detail & color comparison');
        inspect.onclick = () => openImageZoom(audits.map(ref => ({url:fileUrl(ref),label:ref.filename})),0,'checker');
        body.append(inspect);
      }

      const shadeField = document.createElement('label');
      shadeField.className = 'ng-field';
      shadeField.innerHTML = `<span>${tr('展开默认着色模式', 'Default Preview Shading')}</span><select>
        <option value="clay">${tr('🗿 纯白雕塑白模（推荐检视结构）', '🗿 Clay White-Mesh (Structure)')}</option>
        <option value="textured">${tr('🎨 原材质 / 烘焙贴图', '🎨 Textured / Original Material')}</option>
        <option value="wireframe">${tr('🕸️ 白模 + 拓扑线框', '🕸️ Clay + Wireframe')}</option>
      </select>`;
      const shadeSel = shadeField.querySelector('select');
      shadeSel.value = node.params?.defaultShading || 'clay';
      shadeSel.onchange = () => {
        node.params.defaultShading = shadeSel.value;
        hooks.changed();
      };
      body.append(shadeField);

      const openBtn = document.createElement('button');
      openBtn.type = 'button';
      openBtn.className = 'ng-btn cyan ng-open-part-preview-btn';
      openBtn.dataset.compactKeep = '1';
      openBtn.dataset.allowWhenLocked = '1';
      openBtn.style.justifyContent = 'center';
      openBtn.textContent = tr('🗿 展开预览：视图 + 3D 白模', '🗿 Expand Preview: Views + 3D Clay');
      openBtn.onclick = () => partModelPreview?.open(node.id, {
        defaultShading: node.params?.defaultShading || 'clay',
      });
      body.append(openBtn);
      if (cands.length && hooks.exportNodeCandidate) {
        body.append(createNodeExportRow(upMesh?.id || node.id));
      }
      return body;
    }

    if (node.type === 'clay_assembly') {
      const tip = document.createElement('div');
      tip.className = 'ng-clay-asm-tip';
      tip.dataset.compactKeep = '1';
      tip.textContent = tr(
        '💡 白模预拼接仅校准各部件空间比例与防穿模接口（不合并网格），确认后仍保持各部件独立进入「3.分件上色」。',
        '💡 Aligns clay proportions & socket fit WITHOUT merging meshes — parts remain independent for per-part coloring.'
      );
      body.append(tip);

      const parts = connectedClayAssemblyParts(g, node.id);
      const list = document.createElement('div');
      list.className = 'ng-part-list';
      list.dataset.compactKeep = '1';
      if (!parts.length) {
        const empty = document.createElement('div');
        empty.style.cssText = 'color:#94a3b8;font-size:11px;padding:6px 0';
        empty.textContent = tr('请将左侧各部件的建模 / 打分节点连入本节点', 'Wire upstream part model / scorer nodes here');
        list.append(empty);
      } else {
        for (const pt of parts) {
          const row = document.createElement('div');
          row.className = 'ng-part-item';
          const tagText = pt.clayAssemblyDone
            ? tr('✓ 已确认分件', '✓ Fit Locked')
            : pt.hasClayMesh
              ? tr('🗿 白模就绪', '🗿 Clay Ready')
              : tr('⏳ 待白模', '⏳ Pending');
          const tagColor = pt.clayAssemblyDone ? '#6ee7b7' : pt.hasClayMesh ? '#7dd3fc' : '#94a3b8';
          row.innerHTML = `<span>${pt.partLabel.replace(/</g, '&lt;')}</span><small style="color:${tagColor}">${tagText}</small>`;
          list.append(row);
        }
      }
      body.append(list);

      const prevUrl = fileUrl(node.data?.previewImage);
      if (prevUrl) {
        const thumbWrap = document.createElement('div');
        thumbWrap.className = 'ng-scorer-board-thumb';
        thumbWrap.dataset.compactKeep = '1';
        const img = document.createElement('img');
        img.src = prevUrl;
        img.alt = 'Clay Assembly Preview';
        img.decoding = 'async';
        const cap = document.createElement('span');
        cap.textContent = node.data?.summaryNote || tr('🗿 白模拼接对位校验图', '🗿 Clay Assembly Check Render');
        thumbWrap.append(img, cap);
        body.append(thumbWrap);
      }

      const shadeField = document.createElement('label');
      shadeField.className = 'ng-field';
      shadeField.innerHTML = `<span>${tr('3D 白模拼接着色模式', '3D Clay Fit Shading')}</span><select>
        <option value="part_clay">${tr('🌈 分件识别色白模（推荐排查穿模/缝隙）', '🌈 Part-ID Clay Tint (Clipping Check)')}</option>
        <option value="clay">${tr('🗿 统一纯白雕塑泥（检视整体剪影）', '🗿 Uniform Sculpt Clay (Silhouette)')}</option>
      </select>`;
      const shadeSel = shadeField.querySelector('select');
      shadeSel.value = node.params?.shadingPreview === 'clay' ? 'clay' : 'part_clay';
      shadeSel.onchange = () => { node.params.shadingPreview = shadeSel.value; hooks.changed(); };
      body.append(shadeField);

      const noteField = document.createElement('label');
      noteField.className = 'ng-field';
      noteField.innerHTML = `<span>${tr('拼接对位要求（可选）', 'Assembly Alignment Note')}</span>`;
      const noteInp = document.createElement('input');
      noteInp.className = 'ng-input';
      noteInp.value = node.params?.assemblyNote || '';
      noteInp.placeholder = tr('如：头与颈柱居中插接、肩甲与胸甲留 2mm 间隙防穿模', 'e.g. Center head on neck plug, keep 2mm clearance on pauldrons');
      noteInp.onchange = () => { node.params.assemblyNote = noteInp.value.trim(); hooks.changed(); };
      noteField.append(noteInp);
      body.append(noteField);

      const openVpBtn = document.createElement('button');
      openVpBtn.type = 'button';
      openVpBtn.className = 'ng-btn cyan ng-open-clay-assembly-vp-btn';
      openVpBtn.dataset.compactKeep = '1';
      openVpBtn.dataset.allowWhenLocked = '1';
      openVpBtn.style.justifyContent = 'center';
      openVpBtn.textContent = tr('🗿 打开 3D 视口白模拼接（全白模 / 分件色）', '🗿 Open 3D Clay Assembly Viewport');
      openVpBtn.onclick = () => {
        setWorkspaceMode('viewport');
        window.dispatchEvent(new CustomEvent('morphogem-open-clay-assembly-vp', {
          detail: {shading: node.params?.shadingPreview === 'clay' ? 'clay' : 'part_clay'},
        }));
      };
      body.append(openVpBtn);

      const confirmBtn = document.createElement('button');
      confirmBtn.type = 'button';
      confirmBtn.className = `ng-btn ${node.data?.confirmed ? 'subtle' : 'emerald'} ng-confirm-clay-assembly-btn`;
      confirmBtn.dataset.compactKeep = '1';
      confirmBtn.style.justifyContent = 'center';
      confirmBtn.textContent = node.data?.confirmed
        ? tr('✓ 已确认白模拼接（保持分件进入上色）', '✓ Clay Fit Confirmed (Per-Part Coloring)')
        : tr('✓ 确认白模拼接 · 全部进入「分件上色」', '✓ Confirm Clay Fit → Per-Part Coloring');
      confirmBtn.onclick = () => {
        if (isNodeLocked(node.id)) return;
        pushUndo();
        const res = confirmClayAssemblyAndAdvanceToColoring(g, [node.id], {allowWithoutMesh: true});
        hooks.changed();
        render();
        hooks.toast(tr(
          `✓ 已确认白模拼接！${res.advancedCount} 个部件保持独立分件，已全部进入「3.分件上色」阶段！`,
          `✓ Clay assembly confirmed! ${res.advancedCount} independent parts advanced to Stage 3 Per-Part Coloring!`
        ));
      };
      body.append(confirmBtn);

      const aiFitBtn = document.createElement('button');
      aiFitBtn.type = 'button';
      aiFitBtn.className = 'ng-btn primary ng-single-req-btn';
      aiFitBtn.dataset.compactKeep = '1';
      aiFitBtn.dataset.allowWhenLocked = '1';
      aiFitBtn.style.justifyContent = 'center';
      aiFitBtn.disabled = Boolean(hooks.session?.()?.isRequestingViews?.());
      aiFitBtn.textContent = tr('🧠 AI 白模拼接', '🧠 AI Clay Assembly');
      aiFitBtn.onclick = () => hooks.runAgyMaster?.({intentStage: 'clay', targetNodeIds: [node.id]});
      body.append(aiFitBtn);

      if (isNodeLocked(node.id)) {
        const unlockBtn = document.createElement('button');
        unlockBtn.type = 'button';
        unlockBtn.className = 'ng-btn danger ng-unlock-node-btn';
        unlockBtn.dataset.allowWhenLocked = '1';
        unlockBtn.style.justifyContent = 'center';
        unlockBtn.textContent = tr('🔓 解锁此节点', '🔓 Unlock Node');
        unlockBtn.onclick = () => void unlockSpecificNodes([node.id]);
        body.append(unlockBtn);
      }
      return body;
    }

    if (node.type === 'assembly_export') {
      const matField = document.createElement('label');
      matField.className = 'ng-field';
      matField.innerHTML = '<span>最终材质着色模式</span><select><option value="pbr">标准 PBR（通用引擎 / 写实 / 复合）</option><option value="mtoon">二次元 MToon 卡通材质</option></select>';
      const matSel = matField.querySelector('select');
      matSel.value = node.params?.materialMode || 'pbr';
      matSel.onchange = () => { node.params.materialMode = matSel.value; hooks.changed(); updateStatusesOnly(); };
      body.append(matField);

      const connected = connectedAssemblyMeshes(g, node.id);
      const list = document.createElement('div');
      list.className = 'ng-part-list';
      if (!connected.length) {
        const empty = document.createElement('div');
        empty.style.cssText = 'color:#64748b;font-size:11.5px;padding:6px 0';
        empty.textContent = '暂无已生成的 3D 部件接入（左侧建模节点完成后将自动汇入）';
        list.append(empty);
      } else {
        for (const item of connected) {
          const row = document.createElement('div');
          row.className = 'ng-part-item';
          row.innerHTML = `<span>✓ ${item.partLabel.replace(/</g, '&lt;')}</span><small style="color:#86efac">已接入</small>`;
          list.append(row);
        }
      }
      body.append(list);

      const btn3d = document.createElement('button');
      btn3d.type = 'button';
      btn3d.className = 'ng-btn primary';
      btn3d.dataset.compactKeep = '1';
      btn3d.style.justifyContent = 'center';
      btn3d.textContent = '🧍 打开 3D 视口调整各部件比例与位置';
      btn3d.onclick = () => setWorkspaceMode('viewport');

      const btnExp = document.createElement('button');
      btnExp.type = 'button';
      btnExp.className = 'ng-btn emerald';
      btnExp.dataset.compactKeep = '1';
      btnExp.style.justifyContent = 'center';
      btnExp.disabled = connected.length === 0;
      btnExp.textContent = '📦 合并导出最终模型 (FBX / GLB / Blend)';
      btnExp.onclick = () => hooks.exportGraphAssets(node.id);

      const rigBusy = Boolean(hooks.isRigExporting?.());
      const btnRig = document.createElement('button');
      btnRig.type = 'button';
      btnRig.className = 'ng-btn primary';
      btnRig.style.justifyContent = 'center';
      btnRig.disabled = connected.length === 0 || rigBusy;
      btnRig.textContent = rigBusy
        ? tr('⏳ VRM 绑骨进行中（预计 2~5 分钟，请勿重复点击）…', '⏳ VRM Auto-Rigging in progress (2–5 min, please wait)...')
        : tr('🦴 一键 VRM 绑骨并挂回独立头发 (FBX / GLB / Blend)', '🦴 1-Click VRM Auto-Rig + Head-Bound Hair (FBX / GLB / Blend)');
      btnRig.onclick = () => {
        if (btnRig.disabled || hooks.isRigExporting?.()) return;
        btnRig.disabled = true;
        hooks.exportRiggedAssets?.(node.id);
      };

      body.append(btn3d, btnExp, btnRig);
      return body;
    }

    if (node.type === 'live2d_layers') {
      const topRow = document.createElement('div');
      topRow.className = 'ng-row2';

      const idField = document.createElement('label');
      idField.className = 'ng-field';
      idField.innerHTML = `<span>${tr('角色 ID', 'Character ID')}</span>`;
      const idInp = document.createElement('input');
      idInp.className = 'ng-input';
      idInp.value = node.params?.characterId || 'my-character';
      idInp.placeholder = 'my-character';
      idInp.onchange = () => {
        node.params.characterId = (idInp.value || '').trim().replace(/[^a-zA-Z0-9_-]/g, '_') || 'my-character';
        idInp.value = node.params.characterId;
        hooks.changed();
        render();
      };
      idField.append(idInp);

      const morphField = document.createElement('label');
      morphField.className = 'ng-field';
      morphField.innerHTML = `<span>${tr('角色形态', 'Morphology')}</span>`;
      const morphSel = document.createElement('select');
      for (const m of LIVE2D_MORPHOLOGY_OPTIONS) {
        const opt = document.createElement('option');
        opt.value = m.id;
        opt.textContent = tr(m.zh, m.en);
        morphSel.append(opt);
      }
      morphSel.value = node.params?.morphology || 'humanoid';
      morphSel.onchange = () => {
        node.params.morphology = morphSel.value;
        hooks.changed();
        updateStatusesOnly();
      };
      morphField.append(morphSel);
      topRow.append(idField, morphField);

      const dimRow = document.createElement('div');
      dimRow.className = 'ng-row2';

      const resField = document.createElement('label');
      resField.className = 'ng-field';
      resField.innerHTML = `<span>${tr('画布分辨率', 'Canvas Size')}</span><select><option value="512">512 × 512</option><option value="1024">1024 × 1024</option><option value="1536">1536 × 1536</option><option value="2048">2048 × 2048 (2K)</option></select>`;
      const resSel = resField.querySelector('select');
      const curSize = node.params?.canvasWidth || 1024;
      if (![512, 1024, 1536, 2048].includes(curSize)) {
        const customOpt = document.createElement('option');
        customOpt.value = String(curSize);
        customOpt.textContent = `${curSize} × ${node.params?.canvasHeight || curSize}`;
        resSel.append(customOpt);
      }
      resSel.value = String(curSize);
      resSel.onchange = () => {
        const sz = Number(resSel.value) || 1024;
        node.params.canvasWidth = sz;
        node.params.canvasHeight = sz;
        hooks.changed();
        updateStatusesOnly();
      };

      const exprField = document.createElement('label');
      exprField.className = 'ng-field';
      exprField.innerHTML = `<span>${tr('表情差分', 'Expressions')}</span>`;
      const exprInp = document.createElement('input');
      exprInp.className = 'ng-input';
      exprInp.value = Array.isArray(node.params?.expressions) ? node.params.expressions.join(', ') : 'happy, surprised, angry, shy';
      exprInp.placeholder = 'happy, surprised, angry, shy';
      exprInp.onchange = () => {
        const parsed = exprInp.value.split(/[,，\s]+/).map(s => s.trim()).filter(Boolean);
        node.params.expressions = parsed.length ? parsed : ['happy', 'surprised', 'angry', 'shy'];
        exprInp.value = node.params.expressions.join(', ');
        hooks.changed();
        updateStatusesOnly();
      };
      exprField.append(exprInp);
      dimRow.append(resField, exprField);

      const optsBox = document.createElement('div');
      optsBox.style.cssText = 'display:flex;flex-direction:column;gap:5px;padding:7px 9px;border-radius:8px;background:rgba(244,114,182,0.10);border:1px solid rgba(244,114,182,0.34)';

      const mvLbl = document.createElement('label');
      mvLbl.style.cssText = 'display:flex;align-items:center;gap:6px;font-size:11.5px;color:#fbcfe8;font-weight:600;cursor:pointer';
      const mvChk = document.createElement('input');
      mvChk.type = 'checkbox';
      mvChk.checked = node.params?.enableMultiView !== false;
      mvChk.onchange = () => { node.params.enableMultiView = mvChk.checked; hooks.changed(); updateStatusesOnly(); };
      mvLbl.append(mvChk, document.createTextNode(tr('开启九宫格光流转头 (9-View Morph)', 'Enable 9-View Optical-Flow Head Turn')));

      const ltLbl = document.createElement('label');
      ltLbl.style.cssText = 'display:flex;align-items:center;gap:6px;font-size:11.5px;color:#fce7f3;font-weight:600;cursor:pointer';
      const ltChk = document.createElement('input');
      ltChk.type = 'checkbox';
      ltChk.checked = Boolean(node.params?.enableLighting);
      ltChk.onchange = () => { node.params.enableLighting = ltChk.checked; hooks.changed(); updateStatusesOnly(); };
      ltLbl.append(ltChk, document.createTextNode(tr('开启动态法线/深度打光 (Normal/Depth)', 'Enable Dynamic Normal/Depth Lighting')));

      optsBox.append(mvLbl, ltLbl);

      const hintField = document.createElement('label');
      hintField.className = 'ng-field';
      hintField.innerHTML = `<span>${tr('拆层细节补充（可选）', 'Layering Notes (Optional)')}</span>`;
      const hintInp = document.createElement('input');
      hintInp.className = 'ng-input';
      hintInp.value = node.params?.promptHint || '';
      hintInp.placeholder = tr('如：保留独立双马尾发束、可动猫耳、披风拆前后层', 'e.g. separate twin-tails, movable ears, split cape');
      hintInp.onchange = () => { node.params.promptHint = hintInp.value.trim(); hooks.changed(); updateStatusesOnly(); };
      hintField.append(hintInp);

      // Master thumbnail & layer count summary
      const layersList = Array.isArray(node.data?.layers) ? node.data.layers.filter(l => l?.doc?.path) : [];
      const srcEdge = incomingEdges(g, node.id, 'source')[0];
      const srcImgDoc = srcEdge ? getNode(g, srcEdge.fromNode)?.data?.image : null;
      const previewDoc = node.data?.masterImage || srcImgDoc || null;
      const previewUrl = fileUrl(previewDoc);
      const mvCount = node.data?.multiView?.views ? Object.keys(node.data.multiView.views).length : 0;

      const summaryCard = document.createElement('div');
      summaryCard.style.cssText = 'display:flex;align-items:center;gap:10px;padding:7px 9px;border-radius:8px;background:#090e1a;border:1px solid #1e293b';
      const thumbBox = document.createElement('div');
      thumbBox.style.cssText = 'width:54px;height:54px;border-radius:6px;background:#111827;border:1px solid #334155;flex-shrink:0;overflow:hidden;display:flex;align-items:center;justify-content:center;font-size:20px';
      if (previewUrl) {
        const img = document.createElement('img');
        img.src = previewUrl;
        img.alt = node.params?.characterId || 'master';
        img.style.cssText = 'width:100%;height:100%;object-fit:contain';
        thumbBox.append(img);
      } else {
        thumbBox.textContent = '🎭';
      }
      const metaCol = document.createElement('div');
      metaCol.style.cssText = 'flex:1;min-width:0;display:flex;flex-direction:column;gap:3px';
      const countLine = document.createElement('div');
      countLine.style.cssText = 'font-size:12px;font-weight:700;color:' + (layersList.length ? '#f9a8d4' : '#94a3b8');
      countLine.textContent = layersList.length
        ? tr(`✓ 已拆出 ${layersList.length} 个像素锁定图层`, `✓ ${layersList.length} Pixel-Locked Layers Ready`)
        : tr('尚未拆层（等待 AI 拆层写回）', 'No layers sliced yet');
      const subLine = document.createElement('div');
      subLine.style.cssText = 'font-size:10.5px;color:#94a3b8;overflow:hidden;text-overflow:ellipsis;white-space:nowrap';
      const subTags = [];
      if (node.data?.masterImage) subTags.push(tr('已锁定主图', 'Master Locked'));
      if (mvCount > 0) subTags.push(tr(`${mvCount} 视角转头`, `${mvCount} Morph Views`));
      if (node.data?.lighting) subTags.push(tr('已载入打光贴图', 'Lighting Maps'));
      if (!subTags.length) subTags.push(tr(`${curSize}×${node.params?.canvasHeight || curSize} RGBA · Cubism 规范`, `${curSize}×${node.params?.canvasHeight || curSize} RGBA · Cubism Spec`));
      subLine.textContent = subTags.join(' · ');
      metaCol.append(countLine, subLine);
      summaryCard.append(thumbBox, metaCol);

      const requestBtn = document.createElement('button');
      requestBtn.type = 'button';
      requestBtn.className = 'ng-btn primary';
      requestBtn.style.justifyContent = 'center';
      const queued = live2dQueue.list().find(job => job.targetNodeIds.includes(node.id));
      if (queued) {
        requestBtn.disabled = queued.status !== 'queued';
        requestBtn.textContent = requestBtn.disabled
          ? tr('2.5D 正在派发…', 'Dispatching Live2D…')
          : tr('已排队 · 取消 2.5D 任务', 'Queued · Cancel Live2D');
        requestBtn.onclick = () => live2dQueue.cancel(queued.id);
      } else {
        requestBtn.textContent = canDispatchLive2D() && !live2dQueue.list().length
          ? tr('🎭 派发主控 · 2.5D 拆层与绑骨', '🎭 Dispatch Live2D Layers & Rig to Master AI')
          : tr('排队 · 2.5D 拆层与绑骨', 'Queue Live2D Layers & Rig');
        requestBtn.onclick = () => void requestLive2D([node.id]);
      }

      summaryCard.dataset.compactKeep = requestBtn.dataset.compactKeep = '1';
      body.append(topRow, dimRow, optsBox, hintField, summaryCard, requestBtn);
      return body;
    }

    if (node.type === 'live2d_rig') {
      const swBox = document.createElement('div');
      swBox.style.cssText = 'display:flex;flex-direction:column;gap:5px;padding:7px 9px;border-radius:8px;background:rgba(167,139,250,0.10);border:1px solid rgba(167,139,250,0.34)';

      const mkSwitch = (key, zhTxt, enTxt) => {
        const lbl = document.createElement('label');
        lbl.style.cssText = 'display:flex;align-items:center;gap:6px;font-size:11.5px;color:#ede9fe;font-weight:600;cursor:pointer';
        const chk = document.createElement('input');
        chk.type = 'checkbox';
        chk.checked = node.params?.[key] !== false;
        chk.onchange = () => {
          node.params[key] = chk.checked;
          hooks.changed();
          updateStatusesOnly();
        };
        lbl.append(chk, document.createTextNode(tr(zhTxt, enTxt)));
        return lbl;
      };
      swBox.append(
        mkSwitch('enablePhysics', '启用物理摇曳（头发 / 衣摆 / 饰品）', 'Enable Physics Sway (Hair / Cloth)'),
        mkSwitch('enableLipSync', '启用音频 / 麦克风口型同步', 'Enable Audio / Mic Lip-Sync'),
        mkSwitch('enableAutoBlink', '启用自然自动眨眼', 'Enable Auto-Blink')
      );

      // Audit score badge & artifact readiness strip
      const audit = node.data?.audit || null;
      const score = Number.isFinite(audit?.score) ? Math.round(audit.score) : null;
      const auditCard = document.createElement('div');
      auditCard.style.cssText = 'display:flex;flex-direction:column;gap:5px;padding:7px 9px;border-radius:8px;background:#090e1a;border:1px solid #1e293b';

      const auditHead = document.createElement('div');
      auditHead.style.cssText = 'display:flex;align-items:center;justify-content:space-between;gap:8px';
      const auditTitle = document.createElement('span');
      auditTitle.style.cssText = 'font-size:11px;color:#94a3b8;font-weight:600';
      auditTitle.textContent = tr('皮套质量审计', 'Rig Quality Audit');

      const scoreBadge = document.createElement('span');
      if (score !== null) {
        const okScore = score >= 80;
        const warnScore = score >= 50 && score < 80;
        const bg = okScore ? 'rgba(34,197,94,0.20)' : warnScore ? 'rgba(245,158,11,0.22)' : 'rgba(239,68,68,0.22)';
        const bd = okScore ? 'rgba(34,197,94,0.5)' : warnScore ? 'rgba(245,158,11,0.5)' : 'rgba(239,68,68,0.5)';
        const fg = okScore ? '#86efac' : warnScore ? '#fde68a' : '#fca5a5';
        scoreBadge.style.cssText = `font-size:11px;font-weight:700;padding:2px 8px;border-radius:999px;background:${bg};border:1px solid ${bd};color:${fg}`;
        scoreBadge.textContent = okScore ? `${score}/100 Ready` : `${score}/100`;
      } else {
        scoreBadge.style.cssText = 'font-size:10.5px;font-weight:600;padding:2px 7px;border-radius:999px;background:rgba(148,163,184,0.14);border:1px solid rgba(148,163,184,0.28);color:#94a3b8';
        scoreBadge.textContent = tr('待审计', 'Not Audited');
      }
      auditHead.append(auditTitle, scoreBadge);

      const assetPills = document.createElement('div');
      assetPills.className = 'ng-pills';
      const addAssetPill = (label, ok) => {
        const sp = document.createElement('span');
        sp.style.cssText = ok
          ? 'font-size:10px;padding:2px 6px;border-radius:4px;background:rgba(34,197,94,0.16);border:1px solid rgba(34,197,94,0.38);color:#86efac'
          : 'font-size:10px;padding:2px 6px;border-radius:4px;background:#0f172a;border:1px solid #1e293b;color:#64748b';
        sp.textContent = `${ok ? '✓ ' : ''}${label}`;
        assetPills.append(sp);
      };
      addAssetPill('rig.json', Boolean(node.data?.rigDoc?.path));
      addAssetPill('head_morph.json', Boolean(node.data?.headMorphDoc?.path));
      addAssetPill('manifest.json', Boolean(node.data?.manifestDoc?.path));
      auditCard.append(auditHead, assetPills);

      if (audit && Array.isArray(audit.checks)) {
        const passCnt = audit.checks.filter(c => c?.passed).length;
        const failCnt = audit.checks.length - passCnt;
        const diag = document.createElement('div');
        diag.style.cssText = 'font-size:10.5px;color:#94a3b8';
        diag.textContent = tr(
          `质检项：${passCnt}/${audit.checks.length} 通过${failCnt ? ` · ${failCnt} 项待修` : ''}`,
          `Checks: ${passCnt}/${audit.checks.length} passed${failCnt ? ` · ${failCnt} failed` : ''}`
        );
        auditCard.append(diag);
      } else if (audit && (Array.isArray(audit.errors) || Array.isArray(audit.warnings))) {
        const errCnt = Array.isArray(audit.errors) ? audit.errors.length : 0;
        const warnCnt = Array.isArray(audit.warnings) ? audit.warnings.length : 0;
        const diag = document.createElement('div');
        diag.style.cssText = 'font-size:10.5px;color:#94a3b8';
        diag.textContent = tr(`诊断：${errCnt} 错误 · ${warnCnt} 警告`, `Diagnostics: ${errCnt} errors · ${warnCnt} warnings`);
        auditCard.append(diag);
      }

      const rigBusy = live2dBusyIds.has(node.id) || isNodeLocked(node.id);
      const upLayersEdge = incomingEdges(g, node.id, 'layers2d')[0];
      const upLayers = upLayersEdge ? getNode(g, upLayersEdge.fromNode) : null;
      const canAudit = Boolean(node.data?.rigDoc?.path || (upLayers?.data?.layers?.length > 0));

      const auditBtn = document.createElement('button');
      auditBtn.type = 'button';
      auditBtn.className = 'ng-btn violet';
      auditBtn.style.justifyContent = 'center';
      auditBtn.disabled = rigBusy || !canAudit;
      auditBtn.textContent = live2dBusyIds.has(node.id)
        ? tr('⏳ 正在执行 2.5D 审计…', '⏳ Auditing 2.5D Rig...')
        : tr('🔍 立即审计', '🔍 Run Rig Audit');
      auditBtn.onclick = () => void runLive2DAudit(node.id);

      const previewBtn = document.createElement('button');
      previewBtn.type = 'button';
      previewBtn.className = 'ng-btn primary';
      previewBtn.style.justifyContent = 'center';
      previewBtn.textContent = tr('🎭 在 2.5D 视口预览', '🎭 Preview in 2.5D Viewport');
      previewBtn.onclick = () => {
        g.activeLive2DRigNodeId = node.id;
        setWorkspaceMode('viewport2d');
      };

      previewBtn.dataset.allowWhenLocked = '1';
      for (const el of [auditCard, auditBtn, previewBtn]) el.dataset.compactKeep = '1';
      body.append(swBox, auditCard, auditBtn, previewBtn);
      return body;
    }

    if (node.type === 'live2d_export') {
      const conn = connectedLive2DRigNode(g, node.id);
      const rigNode = conn?.rigNode || null;
      const layersNode = conn?.layersNode || null;
      const layerCount = Array.isArray(layersNode?.data?.layers)
        ? layersNode.data.layers.filter(l => l?.doc?.path).length
        : 0;
      const hasRig = Boolean(rigNode?.data?.rigDoc?.path);
      const charId = layersNode?.params?.characterId || 'my-character';

      const infoList = document.createElement('div');
      infoList.className = 'ng-part-list';
      if (!hasRig && !layerCount) {
        const empty = document.createElement('div');
        empty.style.cssText = 'color:#64748b;font-size:11.5px;padding:6px 0';
        empty.textContent = tr(
          '暂无已绑骨的 2.5D 皮套接入（完成左侧拆层与绑骨后自动汇入）',
          'No rigged 2.5D avatar connected yet (complete upstream layering & rigging first)'
        );
        infoList.append(empty);
      } else {
        const row1 = document.createElement('div');
        row1.className = 'ng-part-item';
        const safeChar = String(charId).replace(/</g, '&lt;');
        row1.innerHTML = `<span>🎭 ${safeChar}</span><small style="color:#f9a8d4">${layerCount} ${tr('层', 'layers')}</small>`;
        infoList.append(row1);

        const row2 = document.createElement('div');
        row2.className = 'ng-part-item';
        const score = Number.isFinite(rigNode?.data?.audit?.score) ? `${Math.round(rigNode.data.audit.score)}/100` : tr('未审计', 'Pending');
        row2.innerHTML = `<span>${hasRig ? '✓ rig.json' : '… rig.json'}</span><small style="color:${hasRig ? '#86efac' : '#94a3b8'}">${score}</small>`;
        infoList.append(row2);
      }

      const optWrap = document.createElement('div');
      optWrap.style.cssText = 'display:flex;flex-direction:column;gap:5px;padding:6px 8px;border-radius:7px;background:#090e1a;border:1px solid #1e293b';
      const mkOpt = (key, zhTxt, enTxt) => {
        const l = document.createElement('label');
        l.style.cssText = 'display:flex;align-items:center;gap:6px;font-size:11.5px;color:#cbd5e1;cursor:pointer';
        const c = document.createElement('input');
        c.type = 'checkbox';
        c.checked = node.params?.[key] !== false;
        c.onchange = () => { node.params[key] = c.checked; hooks.changed(); updateStatusesOnly(); };
        l.append(c, document.createTextNode(tr(zhTxt, enTxt)));
        return l;
      };
      optWrap.append(
        mkOpt('exportPsd', '生成 Live2D Cubism 分层 PSD', 'Generate Cubism Layered PSD'),
        mkOpt('exportRigBundle', '附带 rig.json、图层与转头资产包', 'Include rig.json, layers & morph bundle')
      );

      const expBusy = live2dBusyIds.has(node.id);
      const btnExpPsd = document.createElement('button');
      btnExpPsd.type = 'button';
      btnExpPsd.className = 'ng-btn emerald';
      btnExpPsd.style.justifyContent = 'center';
      btnExpPsd.disabled = expBusy || isNodeLocked(rigNode?.id) || (!hasRig && !layerCount);
      btnExpPsd.textContent = expBusy
        ? tr('⏳ 正在打包 Cubism PSD 与皮套包…', '⏳ Packing Cubism PSD & Rig Bundle...')
        : tr('📦 导出 Cubism PSD + 皮套包 (.zip)', '📦 Export Cubism PSD + Rig Bundle (.zip)');
      btnExpPsd.onclick = () => void runLive2DExport(node.id);

      const btnEnter2d = document.createElement('button');
      btnEnter2d.type = 'button';
      btnEnter2d.className = 'ng-btn primary';
      btnEnter2d.style.justifyContent = 'center';
      btnEnter2d.textContent = tr('🎭 进入 2.5D 实时视口', '🎭 Open 2.5D Live Viewport');
      btnEnter2d.onclick = () => {
        if (rigNode?.id) g.activeLive2DRigNodeId = rigNode.id;
        setWorkspaceMode('viewport2d');
      };

      btnEnter2d.dataset.allowWhenLocked = '1';
      for (const el of [infoList, btnExpPsd, btnEnter2d]) el.dataset.compactKeep = '1';
      body.append(infoList, optWrap, btnExpPsd, btnEnter2d);
      return body;
    }

    return body;
  }

  function refreshModelSteps(graph, model, stepper) {
    const sc = resolveDownstreamScorerNode(graph, model.id);
    for (const btn of stepper.querySelectorAll('[data-stage]')) {
      const stage = btn.dataset.stage;
      const score = model.data?.stageScores?.[stage];
      const done = Boolean(model.data?.completedStages?.[stage]) && (!sc || stage === 'clay_assembly' ||
        (Number.isFinite(score) && score >= effectiveThresholdForStage(sc, stage) &&
         (sc.data?.evaluatedStage !== stage || scorerPassed(sc, graph))));
      btn.classList.toggle('done', done);
      btn.textContent = `${done ? '✓' : ''}${btn.dataset.label}${score != null ? ` ${score}%` : ''}`;
    }
  }

  function updateStatusesOnly() {
    const g = currentGraph();
    for (const n of g.nodes) {
      if (!tripoExecutingIds.has(n.id) && !live2dBusyIds.has(n.id) && n.data?.runtimeStatus) {
        n.data.runtimeStatus = '';
      }
      const card = nodesLayer.querySelector(`.ng-node[data-node-id="${n.id}"]`);
      if (!card) continue;
      const st = nodeStatus(g, n.id);
      if (n.type === 'blender_model') refreshModelSteps(g, n, card);
      const pill = card.querySelector('.ng-status-pill');
      if (pill) {
        pill.dataset.state = st.state;
        const txt = pill.querySelector('.ng-status-text');
        if (txt) txt.textContent = st.label;
      }
    }
  }

  function render() {
    live2dQueue.discardOtherProjects();
    agentReference?.sync();
    if (!flowPanel.hidden) void agentFlow.refresh();
    if (activeMode !== 'canvas' && nodesLayer.childElementCount > 0) {
      pendingCanvasRender = true;
      return;
    }
    pendingCanvasRender = false;
    const g = currentGraph();
    const isCompactMode = Boolean(g.compactPreviewMode);
    root.classList.toggle('ng-compact-preview', isCompactMode);
    const compactBtn = $('#ngCompactModeBtn');
    if (compactBtn) {
      compactBtn.classList.toggle('active', isCompactMode);
      compactBtn.textContent = isCompactMode
        ? tr('📝 展开参数', '📝 Expand Params')
        : tr('👁️ 紧凑看图', '👁️ Compact');
    }
    refreshTemplateSelect();
    refreshGlobalRatioSelect();
    applyWorldTransform();
    nodesLayer.replaceChildren();

    for (const node of g.nodes) {
      const spec = NODE_SPECS[node.type];
      if (!spec) continue;
      const nodeLocked = isNodeLocked(node.id);
      const isCollapsed = Boolean(node.params?.collapsed);
      const card = document.createElement('div');
      card.className = 'ng-node'
        + (selectedNodeIds.has(node.id) ? ' selected' : '')
        + (nodeLocked ? ' locked' : '')
        + (isCollapsed ? ' collapsed' : '')
        + (frontNodeId === node.id ? ' is-front' : '');
      card.dataset.nodeId = node.id;
      card.dataset.type = node.type;
      card.dataset.category = spec.category;
      card.style.left = `${node.x}px`;
      card.style.top = `${node.y}px`;

      card.onpointerdown = ev => {
        bringNodeToFront(node.id);
        if (ev.button === 2) return; // handled by right-click logic
        const additive = ev.shiftKey || ev.ctrlKey || ev.metaKey;
        if (additive) {
          if (selectedNodeIds.has(node.id)) selectedNodeIds.delete(node.id);
          else selectedNodeIds.add(node.id);
          updateSelectionVisuals();
        } else if (!selectedNodeIds.has(node.id)) {
          setSingleSelection(node.id);
        }
        // Blur any active text input if user clicked outside inputs/selects on the card
        if (!ev.target.closest('input, textarea, select')) {
          if (document.activeElement && document.activeElement !== document.body) {
            document.activeElement.blur?.();
          }
        }
      };

      const head = document.createElement('div');
      head.className = 'ng-node-head';
      if (node.type === 'live2d_layers') {
        head.style.background = 'linear-gradient(90deg, rgba(244,114,182,0.30), rgba(23,32,51,0.95))';
      } else if (node.type === 'live2d_rig') {
        head.style.background = 'linear-gradient(90deg, rgba(167,139,250,0.32), rgba(23,32,51,0.95))';
      }
      const titleText = node.type === 'part_design'
        ? `拆件细化：${node.params?.partName || '未命名'}`
        : node.type === 'part_views'
          ? `拆件：${node.params?.partName || '未命名'}`
          : node.type === 'live2d_layers'
            ? `2.5D分层：${node.params?.characterId || node.params?.partName || '未命名'}`
            : (node.params?.title || spec.defaultTitle);
      const badgeText = node.params?.modBadge || spec.badge;

      const collapseBtn = document.createElement('button');
      collapseBtn.type = 'button';
      collapseBtn.className = 'ng-collapse-btn';
      collapseBtn.textContent = isCollapsed ? '▸' : '▾';
      collapseBtn.title = isCollapsed
        ? tr('展开全部参数设置 (快捷键 H)', 'Expand node parameters (H)')
        : tr('折叠繁琐参数，仅保留生成效果图预览 (快捷键 H)', 'Collapse parameters to image-only preview (H)');
      collapseBtn.onclick = ev => {
        ev.stopPropagation();
        node.params.collapsed = !Boolean(node.params?.collapsed);
        hooks.changed();
        render();
        requestAnimationFrame(() => resolveCanvasOverlaps({fit: false}));
      };

      const badgeSpan = document.createElement('span');
      badgeSpan.className = `ng-badge${node.params?.modId ? ' mod-badge' : ''}`;
      badgeSpan.textContent = badgeText;
      const titleSpan = document.createElement('span');
      titleSpan.className = 'ng-head-title';
      titleSpan.textContent = titleText;
      head.append(collapseBtn, badgeSpan, titleSpan);

      const isOutputTerminal = x => x.type === 'assembly_export' || x.type === 'live2d_export';
      const isSoleOutput = isOutputTerminal(node) && g.nodes.filter(isOutputTerminal).length <= 1;
      if (nodeLocked) {
        const lockTag = document.createElement('button');
        lockTag.type = 'button';
        lockTag.className = 'ng-lock-pill';
        lockTag.title = tr('该节点正在锁定保护中 — 点击立即单独解锁此节点', 'Node is locked — click to unlock this node individually');
        lockTag.textContent = tr('🔒 点此解锁', '🔒 Unlock');
        lockTag.onclick = ev => {
          ev.stopPropagation();
          void unlockSpecificNodes([node.id]);
        };
        head.append(lockTag);
      } else if (!isSoleOutput) {
        const del = document.createElement('button');
        del.type = 'button';
        del.className = 'ng-del-btn';
        del.title = '删除此节点 (Del / X)';
        del.textContent = '×';
        del.onclick = ev => {
          ev.stopPropagation();
          deleteNodesByIds([node.id]);
        };
        head.append(del);
      }

      head.onpointerdown = ev => {
        if (ev.button !== 0 || ev.target.closest('button')) return;
        ev.stopPropagation();
        bringNodeToFront(node.id);
        closeQuickMenu();
        closeCtxMenu();
        if (document.activeElement && document.activeElement !== document.body) {
          document.activeElement.blur?.();
        }
        const additive = ev.shiftKey || ev.ctrlKey || ev.metaKey;
        if (additive) {
          if (selectedNodeIds.has(node.id)) selectedNodeIds.delete(node.id);
          else selectedNodeIds.add(node.id);
          updateSelectionVisuals();
          return;
        }
        if (!selectedNodeIds.has(node.id)) {
          setSingleSelection(node.id);
        }
        const startWorld = screenToWorld(ev.clientX, ev.clientY);
        const initialPositions = new Map();
        for (const sid of selectedNodeIds) {
          const sn = getNode(g, sid);
          if (sn) initialPositions.set(sid, {x: sn.x, y: sn.y});
        }
        nodeDrag = {
          startWorldX: startWorld.x,
          startWorldY: startWorld.y,
          moved: false,
          clickedId: node.id,
          initialPositions,
          preSnap: snapshotState(g),
        };
        head.setPointerCapture(ev.pointerId);
      };

      if (!tripoExecutingIds.has(node.id) && !live2dBusyIds.has(node.id) && node.data?.runtimeStatus) {
        node.data.runtimeStatus = '';
      }
      const st = nodeStatus(g, node.id);
      const statusRow = document.createElement('div');
      statusRow.className = 'ng-status-row';
      statusRow.innerHTML = `<span class="ng-status-pill" data-state="${st.state}"><span class="ng-status-dot"></span><span class="ng-status-text"></span></span>`;
      statusRow.querySelector('.ng-status-text').textContent = st.label;

      const portsBar = document.createElement('div');
      portsBar.className = 'ng-ports-bar';
      const inCol = document.createElement('div');
      inCol.className = 'ng-ports-col in';
      for (const inp of spec.inputs) {
        const pEl = document.createElement('div');
        pEl.className = 'ng-port in';
        pEl.dataset.portId = inp.id;
        const dot = document.createElement('span');
        dot.className = 'ng-port-dot in';
        dot.dataset.kind = inp.kind;
        dot.dataset.nodeId = node.id;
        dot.dataset.portId = inp.id;
        if (inp.kind === 'layers2d' || inp.kind === 'rig2d') {
          dot.style.background = KIND_COLORS[inp.kind];
          dot.style.color = KIND_COLORS[inp.kind];
        }
        dot.title = inp.multi ? '拖入多路连接，或向左拖出自动新建上游节点' : '按住向外拖可拔线重连（Blender式），或向左拖出空白处新建上游节点';
        dot.onpointerdown = ev => {
          if (ev.button !== 0) return;
          ev.stopPropagation();
          ev.preventDefault();
          closeQuickMenu();
          closeCtxMenu();
          if (isNodeLocked(node.id)) {
            hooks.toast('🔒 该节点正在执行任务中，输入连线已锁定保护');
            return;
          }
          const w = screenToWorld(ev.clientX, ev.clientY);
          const existing = incomingEdges(g, node.id, inp.id);
          if (existing.length && !inp.multi) {
            // Blender-style unplug existing wire & turn into outgoing drag from its source!
            const oldEdge = existing[0];
            pushUndo();
            disconnectEdge(g, oldEdge.id);
            wireDrag = {
              dir: 'out',
              nodeId: oldEdge.fromNode,
              portId: oldEdge.fromPort,
              kind: inp.kind,
              x: w.x,
              y: w.y,
              startClientX: ev.clientX,
              startClientY: ev.clientY,
              unplugged: true,
            };
            highlightCompatPorts(g, 'out', oldEdge.fromNode, oldEdge.fromPort, inp.kind);
            renderEdges();
          } else {
            wireDrag = {
              dir: 'in',
              nodeId: node.id,
              portId: inp.id,
              kind: inp.kind,
              x: w.x,
              y: w.y,
              startClientX: ev.clientX,
              startClientY: ev.clientY,
            };
            highlightCompatPorts(g, 'in', node.id, inp.id, inp.kind);
            renderEdges();
          }
        };
        const lbl = document.createElement('span');
        lbl.textContent = inp.label;
        pEl.append(dot, lbl);
        inCol.append(pEl);
      }

      const outCol = document.createElement('div');
      outCol.className = 'ng-ports-col out';
      for (const out of spec.outputs) {
        const pEl = document.createElement('div');
        pEl.className = 'ng-port out';
        pEl.dataset.portId = out.id;
        const lbl = document.createElement('span');
        lbl.textContent = out.label;
        const dot = document.createElement('span');
        dot.className = 'ng-port-dot out';
        dot.dataset.kind = out.kind;
        dot.dataset.nodeId = node.id;
        dot.dataset.portId = out.id;
        if (out.kind === 'layers2d' || out.kind === 'rig2d') {
          dot.style.background = KIND_COLORS[out.kind];
          dot.style.color = KIND_COLORS[out.kind];
        }
        dot.title = '向右拖向输入端口连接，或拖到空白处松手自动弹出匹配节点菜单';
        dot.onpointerdown = ev => {
          if (ev.button !== 0) return;
          ev.stopPropagation();
          ev.preventDefault();
          closeQuickMenu();
          closeCtxMenu();
          const w = screenToWorld(ev.clientX, ev.clientY);
          wireDrag = {
            dir: 'out',
            nodeId: node.id,
            portId: out.id,
            kind: out.kind,
            x: w.x,
            y: w.y,
            startClientX: ev.clientX,
            startClientY: ev.clientY,
          };
          highlightCompatPorts(g, 'out', node.id, out.id, out.kind);
          renderEdges();
        };
        pEl.append(lbl, dot);
        outCol.append(pEl);
      }
      portsBar.append(inCol, outCol);

      const nodeBody = buildNodeBody(g, node);
      if (nodeLocked) {
        for (const ctrl of nodeBody.querySelectorAll('input, select, textarea, button:not([data-allow-when-locked])')) {
          ctrl.disabled = true;
        }
        for (const dropZone of nodeBody.querySelectorAll('.ng-img-drop')) {
          dropZone.onclick = () => hooks.toast(tr('🔒 该节点已锁定保护，点击右上角「🔒 点此解锁」即可恢复编辑', '🔒 Node is locked — click "🔒 Unlock" in the node header to edit'));
        }
      }
      card.append(head, statusRow, portsBar, nodeBody);
      nodesLayer.append(card);
    }

    syncToolbarButtons();
    requestAnimationFrame(() => renderEdges());
  }

  function highlightCompatPorts(g, dragDir, nodeId, portId) {
    if (dragDir === 'out') {
      for (const inDot of nodesLayer.querySelectorAll('.ng-port-dot.in')) {
        const ok = canConnectPorts(g, nodeId, portId, inDot.dataset.nodeId, inDot.dataset.portId).ok;
        inDot.classList.toggle('compat', ok);
      }
    } else {
      for (const outDot of nodesLayer.querySelectorAll('.ng-port-dot.out')) {
        const ok = canConnectPorts(g, outDot.dataset.nodeId, outDot.dataset.portId, nodeId, portId).ok;
        outDot.classList.toggle('compat', ok);
      }
    }
  }

  function clearPortHighlights() {
    for (const d of nodesLayer.querySelectorAll('.ng-port-dot')) d.classList.remove('compat');
  }

  // --- Stage Pointer Events (Left-Drag Box Select, Middle/Right-Drag Pan, Knife Cut, Context Menu, Double-Click Quick Add) ---
  function isEmptyCanvasTarget(target) {
    if (!target || typeof target.closest !== 'function') return false;
    return !target.closest(
      '.ng-node, .ng-edge-hit, .ng-quick-menu, .ng-ctx-menu, .ng-toolbar, .ng-exec-banner, .ng-nav-toggle, button, input, select, textarea, label'
    );
  }

  function applyLiveBoxSelection(drag) {
    const minX = Math.min(drag.startClientX, drag.curClientX);
    const maxX = Math.max(drag.startClientX, drag.curClientX);
    const minY = Math.min(drag.startClientY, drag.curClientY);
    const maxY = Math.max(drag.startClientY, drag.curClientY);
    const hitIds = new Set();
    for (const card of nodesLayer.querySelectorAll('.ng-node')) {
      const r = card.getBoundingClientRect();
      const intersects = !(r.right < minX || r.left > maxX || r.bottom < minY || r.top > maxY);
      if (intersects && card.dataset.nodeId) hitIds.add(card.dataset.nodeId);
    }
    selectedNodeIds.clear();
    if (drag.additive) {
      for (const id of drag.baseSelection) selectedNodeIds.add(id);
      for (const id of hitIds) selectedNodeIds.add(id);
    } else if (drag.subtractive) {
      for (const id of drag.baseSelection) {
        if (!hitIds.has(id)) selectedNodeIds.add(id);
      }
    } else {
      for (const id of hitIds) selectedNodeIds.add(id);
    }
    for (const el of nodesLayer.querySelectorAll('.ng-node')) {
      el.classList.toggle('selected', selectedNodeIds.has(el.dataset.nodeId));
    }
  }

  stageEl.addEventListener('contextmenu', ev => {
    ev.preventDefault();
  });

  stageEl.addEventListener('dblclick', ev => {
    if (isEmptyCanvasTarget(ev.target)) {
      openQuickMenu(ev.clientX, ev.clientY);
    }
  });

  stageEl.addEventListener('pointerdown', ev => {
    lastMouseClient = {x: ev.clientX, y: ev.clientY};

    // If Grab mode is active: Left click commits, Right click cancels!
    if (grabState) {
      ev.preventDefault();
      ev.stopPropagation();
      if (ev.button === 0) commitGrabMove();
      else cancelGrabMove();
      return;
    }

    // Close floating menus if clicking outside them
    if (!ev.target.closest('#ngQuickMenu')) closeQuickMenu();
    if (!ev.target.closest('#ngCtxMenu')) closeCtxMenu();

    // Right button: track for Knife Cut (Ctrl+Right), Pan (>5px drag), or Context Menu on release
    if (ev.button === 2) {
      if (ev.ctrlKey) {
        const w = screenToWorld(ev.clientX, ev.clientY);
        knifeDrag = {pointsWorld: [[w.x, w.y]], cutEdgeIds: new Set()};
        stageEl.classList.add('knife-mode');
        return;
      }
      const card = ev.target.closest('.ng-node');
      rightClickTrack = {startX: ev.clientX, startY: ev.clientY, nodeId: card?.dataset?.nodeId || null, panned: false};
      const vp = currentGraph().viewport;
      panDrag = {startX: ev.clientX, startY: ev.clientY, origX: vp.panX, origY: vp.panY, isRightBtn: true, moved: false};
      return;
    }

    // Middle mouse button: always Pan (Blender standard!)
    if (ev.button === 1) {
      ev.preventDefault();
      const vp = currentGraph().viewport;
      panDrag = {startX: ev.clientX, startY: ev.clientY, origX: vp.panX, origY: vp.panY, moved: false};
      stageEl.classList.add('panning');
      return;
    }

    if (ev.button !== 0) return;

    // Alt + Left Drag anywhere on stage: Knife Wire Cutter!
    if (ev.altKey && !ev.target.closest('input, select, button')) {
      ev.preventDefault();
      const w = screenToWorld(ev.clientX, ev.clientY);
      knifeDrag = {pointsWorld: [[w.x, w.y]], cutEdgeIds: new Set()};
      stageEl.classList.add('knife-mode');
      return;
    }

    if (!isEmptyCanvasTarget(ev.target)) return;

    if (document.activeElement && document.activeElement !== document.body) {
      document.activeElement.blur?.();
    }

    // Blender-standard Box Marquee Selection by default on Left-Drag empty canvas (or Shift/Ctrl/B-key)
    const shouldBoxSelect = canvasLeftTool === 'box' || ev.shiftKey || ev.ctrlKey || ev.metaKey || boxSelectArmed;
    if (shouldBoxSelect) {
      if (boxSelectArmed) {
        boxSelectArmed = false;
        stageEl.classList.remove('box-mode');
        footerHintEl.textContent = DEFAULT_FOOTER;
      }
      boxSelectDrag = {
        startClientX: ev.clientX,
        startClientY: ev.clientY,
        curClientX: ev.clientX,
        curClientY: ev.clientY,
        additive: ev.shiftKey,
        subtractive: Boolean((ev.ctrlKey || ev.metaKey) && !ev.shiftKey),
        baseSelection: new Set(selectedNodeIds),
        moved: false,
      };
      return;
    }

    // Pan tool mode: Left-Drag on empty canvas pans (and plain click clears selection)
    const vp = currentGraph().viewport;
    panDrag = {startX: ev.clientX, startY: ev.clientY, origX: vp.panX, origY: vp.panY, clearSelOnClick: true, moved: false};
    stageEl.classList.add('panning');
  });

  function updateBoxSelectVisual() {
    if (!boxSelectDrag || !boxSelectDrag.moved) {
      boxSelectEl.hidden = true;
      return;
    }
    const sr = stageEl.getBoundingClientRect();
    const x1 = Math.min(boxSelectDrag.startClientX, boxSelectDrag.curClientX) - sr.left;
    const y1 = Math.min(boxSelectDrag.startClientY, boxSelectDrag.curClientY) - sr.top;
    const w = Math.abs(boxSelectDrag.curClientX - boxSelectDrag.startClientX);
    const h = Math.abs(boxSelectDrag.curClientY - boxSelectDrag.startClientY);
    boxSelectEl.hidden = false;
    boxSelectEl.style.left = `${x1}px`;
    boxSelectEl.style.top = `${y1}px`;
    boxSelectEl.style.width = `${w}px`;
    boxSelectEl.style.height = `${h}px`;
  }

  window.addEventListener('pointermove', ev => {
    lastMouseClient = {x: ev.clientX, y: ev.clientY};

    if (grabState) {
      const g = currentGraph();
      const w = screenToWorld(ev.clientX, ev.clientY);
      const dx = Math.round(w.x - grabState.startWorldX);
      const dy = Math.round(w.y - grabState.startWorldY);
      for (const [id, orig] of grabState.initialPositions) {
        const n = getNode(g, id);
        if (!n) continue;
        n.x = orig.x + dx;
        n.y = orig.y + dy;
        const card = nodesLayer.querySelector(`.ng-node[data-node-id="${id}"]`);
        if (card) {
          card.style.left = `${n.x}px`;
          card.style.top = `${n.y}px`;
        }
      }
      renderEdges();
      return;
    }

    if (knifeDrag) {
      const w = screenToWorld(ev.clientX, ev.clientY);
      const last = knifeDrag.pointsWorld[knifeDrag.pointsWorld.length - 1];
      if (!last || Math.hypot(w.x - last[0], w.y - last[1]) > 4) {
        knifeDrag.pointsWorld.push([w.x, w.y]);
      }
      const g = currentGraph();
      knifeDrag.cutEdgeIds.clear();
      for (const e of g.edges) {
        if (isEdgeLocked(e)) continue;
        const p1 = portCenterInWorld(e.fromNode, 'out', e.fromPort);
        const p2 = portCenterInWorld(e.toNode, 'in', e.toPort);
        if (p1 && p2 && polylineIntersectsBezier(knifeDrag.pointsWorld, p1.x, p1.y, p2.x, p2.y)) {
          knifeDrag.cutEdgeIds.add(e.id);
        }
      }
      renderEdges();
      return;
    }

    if (boxSelectDrag) {
      boxSelectDrag.curClientX = ev.clientX;
      boxSelectDrag.curClientY = ev.clientY;
      if (!boxSelectDrag.moved && Math.hypot(boxSelectDrag.curClientX - boxSelectDrag.startClientX, boxSelectDrag.curClientY - boxSelectDrag.startClientY) > 3) {
        boxSelectDrag.moved = true;
      }
      if (boxSelectDrag.moved) {
        updateBoxSelectVisual();
        applyLiveBoxSelection(boxSelectDrag);
      }
      return;
    }

    if (panDrag) {
      const dist = Math.hypot(ev.clientX - panDrag.startX, ev.clientY - panDrag.startY);
      if (dist > 4) {
        panDrag.moved = true;
        if (rightClickTrack) rightClickTrack.panned = true;
        stageEl.classList.add('panning');
      }
      if (panDrag.moved || !panDrag.isRightBtn) {
        const vp = currentGraph().viewport;
        vp.panX = Math.round(panDrag.origX + (ev.clientX - panDrag.startX));
        vp.panY = Math.round(panDrag.origY + (ev.clientY - panDrag.startY));
        applyWorldTransform();
      }
      return;
    }

    if (nodeDrag) {
      const g = currentGraph();
      const w = screenToWorld(ev.clientX, ev.clientY);
      const dx = Math.round(w.x - nodeDrag.startWorldX);
      const dy = Math.round(w.y - nodeDrag.startWorldY);
      if (Math.abs(dx) > 2 || Math.abs(dy) > 2) nodeDrag.moved = true;
      for (const [id, orig] of nodeDrag.initialPositions) {
        const n = getNode(g, id);
        if (!n) continue;
        n.x = orig.x + dx;
        n.y = orig.y + dy;
        const card = nodesLayer.querySelector(`.ng-node[data-node-id="${id}"]`);
        if (card) {
          card.style.left = `${n.x}px`;
          card.style.top = `${n.y}px`;
        }
      }
      renderEdges();
      return;
    }

    if (wireDrag) {
      const w = screenToWorld(ev.clientX, ev.clientY);
      wireDrag.x = w.x;
      wireDrag.y = w.y;
      renderEdges();
    }
  });

  window.addEventListener('pointerup', ev => {
    if (knifeDrag) {
      const toCut = [...knifeDrag.cutEdgeIds];
      knifeDrag = null;
      stageEl.classList.remove('knife-mode');
      if (toCut.length) {
        const g = currentGraph();
        pushUndo();
        for (const eid of toCut) disconnectEdge(g, eid);
        hooks.changed();
        hooks.toast(`✂ 已划断 ${toCut.length} 条连线`);
      }
      render();
      return;
    }

    if (boxSelectDrag) {
      const drag = boxSelectDrag;
      if (drag.moved) {
        applyLiveBoxSelection(drag);
      } else if (!drag.additive && !drag.subtractive) {
        selectedNodeIds.clear();
      }
      boxSelectDrag = null;
      updateBoxSelectVisual();
      updateSelectionVisuals();
      return;
    }

    if (panDrag) {
      const wasClickEmpty = panDrag.clearSelOnClick && !panDrag.moved;
      panDrag = null;
      stageEl.classList.remove('panning');
      if (wasClickEmpty && selectedNodeIds.size) {
        selectedNodeIds.clear();
        updateSelectionVisuals();
      }
    }

    if (rightClickTrack) {
      const rc = rightClickTrack;
      rightClickTrack = null;
      if (!rc.panned) {
        // Right-click on node, box-selected group, OR empty canvas opens the unified context menu!
        openCtxMenu(ev.clientX, ev.clientY, rc.nodeId);
      }
      return;
    }

    if (nodeDrag) {
      if (nodeDrag.moved) {
        undoStack.push(nodeDrag.preSnap);
        if (undoStack.length > 40) undoStack.shift();
        redoStack.length = 0;
        syncToolbarButtons();
        hooks.changed();
      } else if (selectedNodeIds.size > 1) {
        setSingleSelection(nodeDrag.clickedId);
      }
      nodeDrag = null;
    }

    if (wireDrag) {
      const wd = wireDrag;
      wireDrag = null;
      clearPortHighlights();
      const targetSelector = wd.dir === 'out' ? '.ng-port-dot.in' : '.ng-port-dot.out';
      const hit = document.elementFromPoint(ev.clientX, ev.clientY)?.closest?.(targetSelector);
      const g = currentGraph();

      if (hit) {
        const destNodeId = wd.dir === 'out' ? hit.dataset.nodeId : wd.nodeId;
        if (isNodeLocked(destNodeId)) {
          hooks.toast('🔒 目标节点正在执行任务中，暂时无法改接输入连线');
          render();
          return;
        }
        try {
          if (!wd.unplugged) pushUndo();
          if (wd.dir === 'out') {
            connectPorts(g, wd.nodeId, wd.portId, hit.dataset.nodeId, hit.dataset.portId);
          } else {
            connectPorts(g, hit.dataset.nodeId, hit.dataset.portId, wd.nodeId, wd.portId);
          }
          hooks.changed();
          render();
          return;
        } catch (err) {
          hooks.toast(err.message);
        }
      } else {
        // Released in empty space! If dragged purposefully (> 22px) and wasn't just unplugging to drop, pop Quick-Add Menu!
        const dist = Math.hypot(ev.clientX - wd.startClientX, ev.clientY - wd.startClientY);
        if (wd.unplugged) {
          hooks.changed();
          render();
          if (dist > 60) {
            openQuickMenu(ev.clientX, ev.clientY, {wireFrom: {dir: wd.dir, nodeId: wd.nodeId, portId: wd.portId, kind: wd.kind}});
          }
          return;
        }
        if (dist > 22) {
          render();
          openQuickMenu(ev.clientX, ev.clientY, {wireFrom: {dir: wd.dir, nodeId: wd.nodeId, portId: wd.portId, kind: wd.kind}});
          return;
        }
      }
      render();
    }
  });

  // --- Global Keyboard Shortcuts (Space, Shift+A, Delete/Backspace/X, Shift+D, G, B, A, F, Ctrl+Z/Y) ---
  window.addEventListener('keydown', ev => {
    if (activeMode !== 'canvas' || !flowPanel.hidden) return;
    if (document.querySelector('dialog[open]')) return;

    const activeTag = document.activeElement?.tagName?.toLowerCase() || '';
    const isTyping = activeTag === 'input' || activeTag === 'textarea' || activeTag === 'select' || document.activeElement?.isContentEditable;

    if (isTyping) {
      if (ev.key === 'Escape' && document.activeElement !== quickSearchEl) {
        document.activeElement.blur?.();
      }
      return;
    }

    // Grab mode keyboard handling
    if (grabState) {
      if (ev.key === 'Escape') { ev.preventDefault(); cancelGrabMove(); }
      else if (ev.key === 'Enter') { ev.preventDefault(); commitGrabMove(); }
      return;
    }

    // Escape closes menus / disarms box select / clears selection
    if (ev.key === 'Escape') {
      if (!quickMenuEl.hidden) { closeQuickMenu(); return; }
      if (!ctxMenuEl.hidden) { closeCtxMenu(); return; }
      if (boxSelectArmed) {
        boxSelectArmed = false;
        stageEl.classList.remove('box-mode');
        footerHintEl.textContent = DEFAULT_FOOTER;
        return;
      }
      if (selectedNodeIds.size) {
        selectedNodeIds.clear();
        updateSelectionVisuals();
      }
      return;
    }

    // Undo / Redo: Ctrl+Z, Ctrl+Y, Ctrl+Shift+Z
    if ((ev.ctrlKey || ev.metaKey) && ev.key.toLowerCase() === 'z') {
      ev.preventDefault();
      if (ev.shiftKey) redo();
      else undo();
      return;
    }
    if ((ev.ctrlKey || ev.metaKey) && ev.key.toLowerCase() === 'y') {
      ev.preventDefault();
      redo();
      return;
    }

    // Space OR Shift+A: Open Floating Quick-Add Node & Branch Search Menu!
    if (ev.code === 'Space' || (ev.shiftKey && ev.key.toLowerCase() === 'a')) {
      ev.preventDefault();
      openQuickMenu(lastMouseClient.x, lastMouseClient.y);
      return;
    }

    // Delete / Backspace / X (Blender delete): Delete selected nodes!
    if (ev.key === 'Delete' || ev.key === 'Backspace' || (!ev.ctrlKey && !ev.metaKey && !ev.altKey && ev.key.toLowerCase() === 'x')) {
      if (selectedNodeIds.size) {
        ev.preventDefault();
        deleteNodesByIds([...selectedNodeIds]);
      }
      return;
    }

    // Shift+D or Ctrl+D: Clone selected nodes / branch!
    if ((ev.shiftKey || ev.ctrlKey || ev.metaKey) && ev.key.toLowerCase() === 'd') {
      ev.preventDefault();
      cloneSelectedNodes({startGrab: ev.shiftKey});
      return;
    }

    // G (Blender Grab): Free-move selected nodes!
    if (!ev.ctrlKey && !ev.metaKey && !ev.altKey && ev.key.toLowerCase() === 'g') {
      if (selectedNodeIds.size) {
        ev.preventDefault();
        beginGrabMove(lastMouseClient.x, lastMouseClient.y);
      }
      return;
    }

    // B (Blender Box Select): Arm marquee box select!
    if (!ev.ctrlKey && !ev.metaKey && !ev.altKey && ev.key.toLowerCase() === 'b') {
      ev.preventDefault();
      boxSelectArmed = !boxSelectArmed;
      stageEl.classList.toggle('box-mode', boxSelectArmed);
      footerHintEl.textContent = boxSelectArmed
        ? '框选已就绪：请在画布拖出矩形框选多个节点（Esc 取消）'
        : DEFAULT_FOOTER;
      return;
    }

    // A / Alt+A (Blender Select All / Deselect All)
    if (!ev.ctrlKey && !ev.metaKey && ev.key.toLowerCase() === 'a') {
      ev.preventDefault();
      const g = currentGraph();
      if (ev.altKey) {
        selectedNodeIds.clear();
      } else {
        for (const n of g.nodes) selectedNodeIds.add(n.id);
      }
      updateSelectionVisuals();
      return;
    }

    // L: Auto-Layout all nodes cleanly without overlap
    if (!ev.ctrlKey && !ev.metaKey && !ev.altKey && ev.key.toLowerCase() === 'l') {
      ev.preventDefault();
      autoLayoutCanvas({fit: true});
      return;
    }

    // H (Blender Hide/Collapse Node): Collapse selected nodes, or toggle global Compact Preview if none selected
    if (!ev.ctrlKey && !ev.metaKey && !ev.altKey && ev.key.toLowerCase() === 'h') {
      ev.preventDefault();
      const g = currentGraph();
      if (selectedNodeIds.size) {
        const targets = [...selectedNodeIds].map(id => getNode(g, id)).filter(Boolean);
        const shouldCollapse = targets.some(n => !n.params?.collapsed);
        for (const n of targets) n.params.collapsed = shouldCollapse;
        hooks.changed();
        render();
        requestAnimationFrame(() => resolveCanvasOverlaps({fit: false}));
      } else {
        toggleCompactPreviewMode();
      }
      return;
    }

    // F / Home / . : Focus selected or Fit all
    if (!ev.ctrlKey && !ev.metaKey && (ev.key.toLowerCase() === 'f' || ev.key === 'Home' || ev.key === '.')) {
      ev.preventDefault();
      fitCanvas(ev.key === 'Home' ? false : selectedNodeIds.size > 0);
    }
  });

  stageEl.addEventListener('wheel', ev => {
    if (ev.target.closest('.ng-part-list, .ng-quick-list, select')) return;
    ev.preventDefault();
    const g = currentGraph();
    const vp = g.viewport;
    const rect = stageEl.getBoundingClientRect();
    const mx = ev.clientX - rect.left;
    const my = ev.clientY - rect.top;
    const prevZoom = vp.zoom || 1;
    const factor = ev.deltaY < 0 ? 1.09 : 0.91;
    const nextZoom = Math.max(0.18, Math.min(1.8, prevZoom * factor));
    vp.panX = Math.round(mx - ((mx - vp.panX) / prevZoom) * nextZoom);
    vp.panY = Math.round(my - ((my - vp.panY) / prevZoom) * nextZoom);
    vp.zoom = Number(nextZoom.toFixed(3));
    applyWorldTransform();
    renderEdges();
  }, {passive: false});

  function fitCanvas(selectedOnly = false) {
    const g = currentGraph();
    const pool = (selectedOnly && selectedNodeIds.size)
      ? g.nodes.filter(n => selectedNodeIds.has(n.id))
      : g.nodes;
    if (!pool.length) return;
    const rect = stageEl.getBoundingClientRect();
    if (!rect.width || !rect.height) return;
    const measured = measureDomNodeSizes();
    const compact = Boolean(g.compactPreviewMode);
    const dimOf = n => measured.get(n.id) || estimateNodeSize(n, {compact});
    const minX = Math.min(...pool.map(n => n.x)) - 50;
    const minY = Math.min(...pool.map(n => n.y)) - 50;
    const maxX = Math.max(...pool.map(n => n.x + dimOf(n).width)) + 50;
    const maxY = Math.max(...pool.map(n => n.y + dimOf(n).height)) + 50;
    const bw = Math.max(400, maxX - minX);
    const bh = Math.max(300, maxY - minY);
    const zoom = Math.max(0.18, Math.min(1.08, Math.min(rect.width / bw, rect.height / bh)));
    g.viewport = {
      zoom: Number(zoom.toFixed(3)),
      panX: Math.round((rect.width - bw * zoom) / 2 - minX * zoom),
      panY: Math.round((rect.height - bh * zoom) / 2 - minY * zoom),
    };
    applyWorldTransform();
    renderEdges();
  }

  function recomputeTripoLocks() {
    tripoLockedIds.clear();
    const g = currentGraph();
    for (const tid of tripoExecutingIds) {
      tripoLockedIds.add(tid);
      for (const ie of incomingEdges(g, tid)) {
        tripoLockedIds.add(ie.fromNode);
      }
    }
  }

  async function runTripoNodes(nodeIds) {
    const queue = nodeIds.filter(id => !tripoExecutingIds.has(id) && !isNodeLocked(id));
    if (!queue.length) return;
    for (const id of queue) tripoExecutingIds.add(id);
    recomputeTripoLocks();
    render();
    try {
      await hooks.executeTripoNodes(queue, (nodeId, statusMsg) => {
        const g = currentGraph();
        const n = getNode(g, nodeId);
        if (n) n.data.runtimeStatus = statusMsg;
        updateStatusesOnly();
        syncExecBanner();
      });
    } catch (err) {
      hooks.toast(tr(
        `❌ Tripo 节点执行中断：${err?.message || String(err)}（若 Tripo 已生成完毕，可点击节点上的「📥 从 Tripo 导入已生成模型」免积分直接取回！）`,
        `❌ Tripo execution interrupted: ${err?.message || String(err)} (Click "📥 Import Ready Model from Tripo" on the node if already generated!)`
      ), 7200);
    } finally {
      const g = currentGraph();
      for (const id of queue) {
        tripoExecutingIds.delete(id);
        const n = getNode(g, id);
        if (n) n.data.runtimeStatus = '';
      }
      recomputeTripoLocks();
      render();
    }
  }

  let activeImportTargetNodeId = '';
  let selectedImportModelId = '';

  async function importTripoIntoNode(nodeId, modelId) {
    if (!nodeId || tripoExecutingIds.has(nodeId) || isNodeLocked(nodeId)) return;
    tripoExecutingIds.add(nodeId);
    recomputeTripoLocks();
    render();
    try {
      await hooks.importTripoModelToNode(nodeId, modelId, (nid, statusMsg) => {
        const g = currentGraph();
        const n = getNode(g, nid);
        if (n) n.data.runtimeStatus = statusMsg;
        updateStatusesOnly();
        syncExecBanner();
      });
    } catch (err) {
      hooks.toast(`❌ ${err?.message || String(err)}`, 6500);
    } finally {
      tripoExecutingIds.delete(nodeId);
      const g = currentGraph();
      const n = getNode(g, nodeId);
      if (n) n.data.runtimeStatus = '';
      recomputeTripoLocks();
      render();
    }
  }

  async function populateImportTripoList() {
    const listEl = importTripoDlg.querySelector('#impTripoAssetList');
    const confirmBtn = importTripoDlg.querySelector('#impTripoConfirmBtn');
    listEl.innerHTML = `<div style="padding:18px;text-align:center;color:#94a3b8;font-size:12px">${tr('⏳ 正在读取 Tripo 工作区最近生成的模型列表…', '⏳ Reading recent models from Tripo Studio...')}</div>`;
    confirmBtn.disabled = false;
    try {
      const data = await hooks.fetchTripoAssets();
      const assets = Array.isArray(data?.assets) ? data.assets : [];
      const activeId = data?.activeModelId || '';
      const merged = [...assets];
      if (activeId && !merged.some(a => a.modelId === activeId)) {
        merged.unshift({
          modelId: activeId,
          status: data?.exportReady ? 'ready' : 'generating',
          text: tr('当前 Tripo 窗口打开的模型', 'Currently open model in Tripo'),
          thumbnail: null,
        });
      }
      if (!merged.length) {
        listEl.innerHTML = `<div style="padding:16px;border:1px dashed #334155;border-radius:8px;color:#fbbf24;font-size:12px;line-height:1.5">${tr('未在右侧列表读取到模型卡片。你可以切到「Tripo 账号工作区」点开目标模型，或在下方粘贴其链接后直接点击导出！', 'No asset cards detected in list. Open the model in the Tripo tab or paste its URL below, then click Export!')}</div>`;
        selectedImportModelId = '';
        return;
      }
      const firstReady = merged.find(a => a.modelId === activeId && a.status === 'ready')
        || merged.find(a => a.status === 'ready')
        || merged[0];
      selectedImportModelId = firstReady?.modelId || '';

      const renderCards = () => {
        listEl.innerHTML = '';
        merged.forEach((asset, idx) => {
          const isSel = asset.modelId === selectedImportModelId;
          const isActive = asset.modelId === activeId;
          const isReady = asset.status === 'ready';
          const row = document.createElement('div');
          row.style.cssText = [
            'display:flex',
            'align-items:center',
            'gap:10px',
            'padding:8px 10px',
            'border-radius:9px',
            'cursor:pointer',
            `background:${isSel ? 'rgba(16,185,129,0.16)' : '#0f172a'}`,
            `border:1.5px solid ${isSel ? '#10b981' : '#1e293b'}`,
          ].join(';');

          const thumb = document.createElement('div');
          thumb.style.cssText = 'width:48px;height:48px;border-radius:7px;background:#1e293b;flex-shrink:0;overflow:hidden;display:flex;align-items:center;justify-content:center;font-size:18px';
          if (asset.thumbnail) {
            const img = document.createElement('img');
            img.src = asset.thumbnail;
            img.alt = '';
            img.style.cssText = 'width:100%;height:100%;object-fit:cover';
            thumb.append(img);
          } else {
            thumb.textContent = '🧊';
          }

          const info = document.createElement('div');
          info.style.cssText = 'flex:1;min-width:0;display:flex;flex-direction:column;gap:3px';
          const topLine = document.createElement('div');
          topLine.style.cssText = 'display:flex;align-items:center;gap:6px;flex-wrap:wrap;font-size:12px;font-weight:600;color:#f8fafc';
          topLine.textContent = idx === 0
            ? tr(`#1 最新模型 (${asset.modelId.slice(0, 8)})`, `#1 Newest (${asset.modelId.slice(0, 8)})`)
            : `#${idx + 1} (${asset.modelId.slice(0, 8)})`;
          if (isActive) {
            const curBadge = document.createElement('span');
            curBadge.style.cssText = 'font-size:10.5px;padding:1px 6px;border-radius:999px;background:rgba(56,189,248,0.22);border:1px solid #38bdf8;color:#bae6fd';
            curBadge.textContent = tr('当前预览中', 'Currently Open');
            topLine.append(curBadge);
          }
          const stBadge = document.createElement('span');
          stBadge.style.cssText = isReady
            ? 'font-size:10.5px;padding:1px 6px;border-radius:999px;background:rgba(34,197,94,0.2);color:#86efac'
            : 'font-size:10.5px;padding:1px 6px;border-radius:999px;background:rgba(245,158,11,0.2);color:#fde68a';
          stBadge.textContent = isReady ? tr('✓ 已生成就绪', '✓ Ready') : tr('⏳ 生成中', '⏳ Generating');
          topLine.append(stBadge);

          const subLine = document.createElement('div');
          subLine.style.cssText = 'font-size:11px;color:#94a3b8;overflow:hidden;text-overflow:ellipsis;white-space:nowrap';
          subLine.textContent = `UUID: ${asset.modelId}${asset.text ? ` · ${asset.text}` : ''}`;
          info.append(topLine, subLine);

          row.append(thumb, info);
          row.onclick = () => {
            selectedImportModelId = asset.modelId;
            renderCards();
          };
          listEl.append(row);
        });
      };
      renderCards();
    } catch (err) {
      listEl.innerHTML = `<div style="padding:14px;border:1px solid rgba(239,68,68,0.4);border-radius:8px;color:#fca5a5;font-size:12px">${err?.message || String(err)}</div>`;
    }
  }

  async function openImportTripoDialog(nodeId) {
    const g = currentGraph();
    const targetNode = getNode(g, nodeId);
    if (!targetNode) return;
    activeImportTargetNodeId = nodeId;
    selectedImportModelId = '';
    const manualInp = importTripoDlg.querySelector('#impTripoManualInput');
    if (manualInp) manualInp.value = '';
    const titleEl = importTripoDlg.querySelector('#impTripoTitle');
    if (titleEl) {
      titleEl.textContent = tr(
        `📥 导入已生成模型 → ${targetNode.params?.title || '3D 节点'}（0 积分）`,
        `📥 Import Ready Model → ${targetNode.params?.title || '3D Node'} (0 Credits)`
      );
    }
    importTripoDlg.showModal();
    await populateImportTripoList();
  }

  importTripoDlg.querySelector('#impTripoCloseX').onclick = () => importTripoDlg.close();
  importTripoDlg.querySelector('#impTripoCancelBtn').onclick = () => importTripoDlg.close();
  importTripoDlg.querySelector('#impTripoRefreshBtn').onclick = () => void populateImportTripoList();
  importTripoDlg.querySelector('#impTripoConfirmBtn').onclick = () => {
    const nid = activeImportTargetNodeId;
    const manualVal = (importTripoDlg.querySelector('#impTripoManualInput')?.value || '').trim();
    const chosenId = manualVal || selectedImportModelId || '';
    importTripoDlg.close();
    if (nid) {
      void importTripoIntoNode(nid, chosenId);
    }
  };

  async function runLive2DAudit(nodeId) {
    if (!nodeId || live2dBusyIds.has(nodeId)) return;
    live2dBusyIds.add(nodeId);
    render();
    try {
      if (typeof hooks.auditLive2DRig === 'function') {
        await hooks.auditLive2DRig(nodeId);
        return;
      }
      const {project: curP, files: curF} = hooks.get();
      const packed = await packProject(curP, curF);
      const res = await fetch('/api/node-graph/live2d/audit', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/octet-stream',
          'X-Node-Id': nodeId,
        },
        body: packed.bytes,
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw Error(data.error || `2.5D Audit failed (${res.status})`);

      const nextP = structuredClone(curP);
      const nextF = new Map(curF);
      const ng = ensureNodeGraph(nextP);
      const rn = getNode(ng, data.rigNodeId || nodeId);
      if (rn) {
        rn.data ??= {};
        rn.data.audit = data.audit || null;
        if (data.manifest) {
          const manifestBytes = new TextEncoder().encode(JSON.stringify(data.manifest, null, 2));
          const mDoc = await registerGraphDocument(nextP, nextF, 'manifest.json', manifestBytes, `live2d-manifest-${rn.id}`);
          rn.data.manifestDoc = {...mDoc, mime: 'application/json'};
        }
      }
      pruneUnusedGraphDocuments(nextP, nextF);
      await hooks.commit(nextP, nextF);
      const score = Number.isFinite(data.audit?.score) ? `${Math.round(data.audit.score)}/100` : 'OK';
      hooks.toast(tr(`✓ 2.5D 皮套审计完成：${score}`, `✓ 2.5D Rig audit completed: ${score}`));
    } catch (err) {
      hooks.toast(`❌ ${err?.message || String(err)}`, 5200);
    } finally {
      live2dBusyIds.delete(nodeId);
      render();
    }
  }

  async function runLive2DExport(nodeId) {
    if (!nodeId || live2dBusyIds.has(nodeId)) return;
    live2dBusyIds.add(nodeId);
    render();
    try {
      if (typeof hooks.exportLive2DAssets === 'function') {
        await hooks.exportLive2DAssets(nodeId);
        return;
      }
      hooks.toast(tr('⏳ 正在打包 Cubism 分层 PSD 与 2.5D 皮套资产包…', '⏳ Packing Cubism layered PSD & 2.5D rig bundle...'), 8000);
      const {project: curP, files: curF} = hooks.get();
      const packed = await packProject(curP, curF);
      const res = await fetch('/api/node-graph/live2d/export-psd', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/octet-stream',
          'X-Node-Id': nodeId,
        },
        body: packed.bytes,
      });
      if (!res.ok) {
        const err = await res.json().catch(() => ({}));
        throw Error(err.error || `Cubism PSD export failed (${res.status})`);
      }
      const zipBlob = await res.blob();
      const g = currentGraph();
      const conn = connectedLive2DRigNode(g, nodeId);
      const charId = (conn?.layersNode?.params?.characterId || curP.name || 'character').replace(/[\\/:*?"<>|\x00-\x1f]+/g, '_').trim() || 'character';
      hooks.download?.(zipBlob, `${charId}-live2d-cubism.zip`);
      const expNode = getNode(g, nodeId);
      if (expNode) {
        expNode.data ??= {};
        expNode.data.exportRecord = {
          exportedAt: new Date().toISOString(),
          sourceStamp: nodeInputStamp(g, expNode.id),
        };
        hooks.changed();
      }
      hooks.toast(tr(`✓ 已成功导出 ${charId}-live2d-cubism.zip！`, `✓ Exported ${charId}-live2d-cubism.zip!`));
    } catch (err) {
      hooks.toast(`❌ ${err?.message || String(err)}`, 5500);
    } finally {
      live2dBusyIds.delete(nodeId);
      render();
    }
  }

  async function applyTemplateByKey(presetKey) {
    const sel = $('#ngTemplateSelect');
    const g = currentGraph();
    if (hasAnyLockedNode() || live2dBusyIds.size) {
      if (sel) sel.value = g.preset || 'standard_split';
      hooks.toast(tr(
        '🔒 当前有正在执行或等待拆图的锁定节点，请等待完成或先取消锁定后再切换模板',
        '🔒 Nodes are currently locked by an active task. Finish or unlock before switching templates.'
      ));
      return;
    }

    try {
      const hasWork = g.nodes.some(
        n => (n.data?.candidates?.length > 0)
          || (n.type === 'part_design' && Boolean(n.data?.image?.path))
          || (n.data?.views && Object.values(n.data.views).some(Boolean))
          || (n.type === 'live2d_layers' && (n.data?.layers?.length || n.data?.masterImage || n.data?.multiView || n.data?.lighting))
          || (n.type === 'live2d_rig' && (n.data?.rigDoc || n.data?.headMorphDoc || n.data?.manifestDoc))
      );
      if (hasWork) {
        const ok = await askConfirmDialog(
          tr('切换整图模板确认', 'Switch Graph Template'),
          tr(
            '切换模板将重置画布节点、已生成模型和 2.5D 皮套资产。确定要切换吗？',
            'Switching templates resets canvas nodes, generated meshes and Live2D assets. Continue?'
          )
        );
        if (!ok) {
          if (sel) sel.value = g.preset || 'standard_split';
          return;
        }
      }

      const oldSrc = g.nodes.find(n => n.type === 'source_image')?.data?.image || null;
      const oldMask = g.nodes.find(n => n.type === 'mask_ref')?.data?.image || null;
      const oldStyle = g.nodes.find(n => n.type === 'style_ref')?.data?.image || null;
      const oldRatio = g.nodes.find(n => n.type === 'ratio_ref')?.data?.image || null;
      const prevPropSpec = structuredClone(ensureGraphProportionSpec(g));
      const {project: curP, files: curF} = hooks.get();
      const p = structuredClone(curP);
      const f = new Map(curF);
      let appliedLabel = presetKey;

      if (String(presetKey).startsWith('mod:')) {
        let matchedMod = null;
        let matchedTpl = null;
        for (const mod of (globalThis.__morphogemLoadedMods || []).filter(m => m.enabled)) {
          const found = (mod.templates || []).find(t => t.id === presetKey);
          if (found) { matchedMod = mod; matchedTpl = found; break; }
        }
        if (!matchedTpl) {
          if (sel) sel.value = g.preset || 'standard_split';
          hooks.toast(tr('未找到该 Mod 模板（对应 Mod 可能已禁用）', 'Mod template not found or disabled'));
          return;
        }
        p.nodeGraph = instantiateGraphFromTemplate(matchedTpl);
        p.nodeGraph.preset = presetKey;
        p.nodeGraph.modMeta = {
          id: matchedMod.id,
          name: matchedMod.name,
          author: matchedMod.author,
          promptRules: matchedTpl.promptRules || matchedMod.promptRules || '',
        };
        appliedLabel = matchedTpl.name;
      } else if (String(presetKey).startsWith('custom:')) {
        const tplId = presetKey.slice(7);
        const found = userPresets.templates.find(t => t.id === tplId);
        if (!found) {
          if (sel) sel.value = g.preset || 'standard_split';
          hooks.toast(tr('未找到该自定义模板', 'Custom template not found'));
          return;
        }
        p.nodeGraph = instantiateGraphFromTemplate(found);
        p.nodeGraph.preset = presetKey;
        delete p.nodeGraph.modMeta;
        appliedLabel = found.name;
      } else {
        p.nodeGraph = createTemplateGraph(presetKey);
        p.nodeGraph.preset = presetKey;
        delete p.nodeGraph.modMeta;
        const selOpt = sel?.querySelector(`option[value="${CSS.escape(presetKey)}"]`);
        appliedLabel = selOpt ? selOpt.textContent : presetKey;
      }

      p.placements = {};
      p.nodeGraph.proportionSpec = prevPropSpec;
      ensureGraphProportionSpec(p.nodeGraph);
      if (oldSrc) { const s = p.nodeGraph.nodes.find(n => n.type === 'source_image'); if (s) s.data.image = oldSrc; }
      if (oldMask) { const s = p.nodeGraph.nodes.find(n => n.type === 'mask_ref'); if (s) s.data.image = oldMask; }
      if (oldStyle) { const s = p.nodeGraph.nodes.find(n => n.type === 'style_ref'); if (s) s.data.image = oldStyle; }
      if (oldRatio) { const s = p.nodeGraph.nodes.find(n => n.type === 'ratio_ref'); if (s) s.data.image = oldRatio; }
      pruneUnusedGraphDocuments(p, f);
      selectedNodeIds.clear();
      undoStack.length = 0;
      redoStack.length = 0;
      await hooks.commit(p, f);
      render();
      fitCanvas(false);
      hooks.toast(tr(`✓ 已切换模板：${appliedLabel}`, `✓ Switched template: ${appliedLabel}`));
    } catch (err) {
      if (sel) sel.value = g.preset || 'standard_split';
      hooks.toast(err?.message || String(err));
    }
  }

  // --- Toolbar Bindings ---
  $('#ngTemplateSelect').onchange = ev => void applyTemplateByKey(ev.target.value);
  $('#ngApplyTemplate').onclick = () => void applyTemplateByKey($('#ngTemplateSelect').value);
  $('#ngGlobalRatioSelect').onchange = ev => {
    const chosenId = ev.target.value || 'keep';
    if (chosenId === 'custom') {
      openProportionStudio({autoEnableIfOff: true});
      return;
    }
    const g = currentGraph();
    pushUndo();
    g.proportionSpec = createProportionSpecFromArchetype(chosenId);
    ensureGraphProportionSpec(g);
    refreshGlobalRatioSelect();
    hooks.changed();
    render();
    window.dispatchEvent(new CustomEvent('morphogem-ratio-changed', {
      detail: {ratio: g.proportionSpec.enabled ? g.proportionSpec.headRatio : null, spec: g.proportionSpec},
    }));
    hooks.toast(
      g.proportionSpec.enabled
        ? tr(`📏 已载入体型预设：${formatProportionSummary(g.proportionSpec, false)}（点右侧「🧍调体型」可实时微调肩宽/腿长）`, `📏 Loaded ${formatProportionSummary(g.proportionSpec, true)}`)
        : tr('📏 已恢复为保持原画默认头身与肩胯比例', '📏 Restored original concept proportions')
    );
  };
  $('#ngEditProportionBtn').onclick = () => openProportionStudio({autoEnableIfOff: true});
  onLocaleChange(() => {
    refreshTemplateSelect();
    refreshGlobalRatioSelect();
    syncToolbarButtons();
    const ws2dBtn = modeBar.querySelector('.workspace-mode-btn[data-ws-mode="viewport2d"]');
    if (ws2dBtn) ws2dBtn.textContent = tr('🎭 Live2D · 2.5D 皮套', '🎭 2.5D Live2D');
  });
  $('#ngSaveTemplate').onclick = () => openSavePresetDialog('template', {preferSelected: selectedNodeIds.size >= 2});
  $('#ngSaveBranch').onclick = () => openSavePresetDialog('branch');
  $('#ngManagePresets').onclick = () => {
    renderManagePresetsModal();
    manageDlg.showModal();
  };
  $('#ngQuickAddBtn').onclick = ev => {
    const r = ev.currentTarget.getBoundingClientRect();
    openQuickMenu(r.left, r.bottom + 6, {spawnAtStageCenter: true});
  };
  $('#ngUndoBtn').onclick = undo;
  $('#ngRedoBtn').onclick = redo;
  $('#ngDeleteSelected').onclick = () => deleteNodesByIds([...selectedNodeIds]);
  function openModelSettings(x,y) {
    agentFlow.show(false);
    const g = currentGraph();
    let node = g.nodes.find(n => n.type === 'agent_settings');
    if (!node) {
      if (g.nodes.length >= 192) return hooks.toast(tr('画布节点已达上限','Canvas is full'));
      pushUndo();
      node = createNode('agent_settings', x ?? Math.min(0,...g.nodes.map(n=>n.x))-380, y ?? 80);
      g.nodes.push(node);
      hooks.changed();
    }
    setSingleSelection(node.id);
    render();
    fitCanvas(true);
  }
  $('#ngFitCanvas').onclick = () => flowPanel.hidden ? fitCanvas(selectedNodeIds.size > 0) : agentFlow.fit();
  $('#ngAutoLayoutBtn').onclick = () => autoLayoutCanvas({fit: true});
  $('#ngCompactModeBtn').onclick = () => toggleCompactPreviewMode();
  $('#ngGalleryBtn').onclick = () => openMultiViewInspector(null, null, {matrixAll: true});
  const menuAutoLayout = $('#ngMenuAutoLayout');
  if (menuAutoLayout) menuAutoLayout.onclick = () => autoLayoutCanvas({fit: true});
  const menuToggleCompact = $('#ngMenuToggleCompact');
  if (menuToggleCompact) menuToggleCompact.onclick = () => toggleCompactPreviewMode();
  $('#ngInspectAllViewsBtn').onclick = () => openMultiViewInspector(null, null, {matrixAll: true});
  $('#ngExportViewsBtn').onclick = () => openExportViewsModal();
  $('#ngBlenderMcpBtn').onclick = () => void openBlenderMcpModal();
  const agySessBtn = $('#ngAgySessionsBtn');
  if (agySessBtn) agySessBtn.onclick = () => hooks.toggleAgyDrawer?.();
  $('#ngRequestViews').onclick = () => {
    const g = currentGraph();
    const mode = live2DToolbarMode(g);
    if (mode) {
      let ids;
      if (mode === 'selected') ids = selectedLive2DTargets(g);
      else if (mode === 'live2d') ids = g.nodes.filter(n => isLive2DNodeType(n.type) && isAiPipelineNode(n)).map(n => n.id);
      else ids = selectAgyStageExecution(g, null, 'views').targets.map(n => n.id);
      if (mode === 'hybrid') void hooks.requestGraphViews(ids, {stage: 'views'});
      else void requestLive2D(ids);
      return;
    }
    hooks.openAutoProduction?.();
  };
  $('#ngExecViewPrompt').onclick = () => hooks.session?.()?.reopenPromptDialog?.();
  $('#ngExecCancel').onclick = () => void unlockSpecificNodes([]);
  window.addEventListener('morphogem-lock-change', () => render());
  window.addEventListener('morphogem-switch-workspace', ev => {
    if (ev.detail) setWorkspaceMode(ev.detail);
  });
  $('#ngRunAllTripo').onclick = async () => {
    const g = currentGraph();
    for (const n of g.nodes) {
      if (!tripoExecutingIds.has(n.id) && !live2dBusyIds.has(n.id) && n.data?.runtimeStatus) {
        n.data.runtimeStatus = '';
      }
    }
    const stage1Ids = g.nodes
      .filter(n => n.type === 'tripo_mesh' && nodeStatus(g, n.id).state === 'dirty')
      .map(n => n.id);
    const stage2AlreadyDirty = g.nodes
      .filter(n => n.type === 'tripo_retexture' && nodeStatus(g, n.id).state === 'dirty')
      .map(n => n.id);
    if (!stage1Ids.length && !stage2AlreadyDirty.length) {
      hooks.toast(tr(
        '当前没有待执行的 Tripo 建模或 UV 上色节点（请先完成上游四视图拆图，或修改参数后再运行）',
        'No pending Tripo 3D or UV/Retexture nodes to run.'
      ));
      return;
    }
    if (stage1Ids.length) {
      await runTripoNodes(stage1Ids);
    }
    const gAfter = currentGraph();
    const stage2Ids = gAfter.nodes
      .filter(n => n.type === 'tripo_retexture' && nodeStatus(gAfter, n.id).state === 'dirty')
      .map(n => n.id);
    if (stage2Ids.length) {
      await runTripoNodes(stage2Ids);
    }
  };
  const open3DBtn = $('#ngOpen3D');
  if (open3DBtn) open3DBtn.onclick = () => setWorkspaceMode('viewport');

  hiddenImgPicker.onchange = e => {
    const file = e.target.files?.[0];
    hiddenImgPicker.value = '';
    if (file && pendingUploadTarget) {
      void handleImageUpload(file, pendingUploadTarget.nodeId, pendingUploadTarget.viewKey);
    }
  };

  previewDlg.querySelector('#ngReplaceViewInput').onchange = e => {
    const file = e.target.files?.[0];
    e.target.value = '';
    if (file && pendingUploadTarget) {
      void handleImageUpload(file, pendingUploadTarget.nodeId, pendingUploadTarget.viewKey);
    }
  };

  function openLive2DGraph() {
    const g = currentGraph();
    const sourceId = g.nodes.find(n => n.type === 'source_image' && selectedNodeIds.has(n.id))?.id;
    const branch = planLive2DBranch(g, sourceId);
    // The modeling host stages independent edits. Keep every existing node and
    // locked input intact; only append the Live2D branch and its own input links.
    const safeToStage = modelingBusy() && branch.graph.edges
      .filter(e => !g.edges.includes(e))
      .every(e => !isNodeLocked(e.toNode) && isLive2DNodeType(getNode(branch.graph, e.toNode)?.type))
      && g.edges.every(e => branch.graph.edges.includes(e));
    if (branch.changed && (live2dBusyIds.size || (!safeToStage && (hasAnyLockedNode() || agentBusy())))) {
      hooks.toast(tr('请等当前任务结束，再添加 Live2D 制作节点。', 'Wait for the active task to finish before adding Live2D nodes.'));
      return;
    }
    if (branch.changed) {
      pushUndo();
      g.nodes = branch.graph.nodes;
      g.edges = branch.graph.edges;
    }
    agentFlow.show(false);
    setWorkspaceMode('canvas');
    const needsSource = !branch.sourceNode?.data?.image && !branch.layersNode.data?.masterImage && !branch.layersNode.data?.layers?.length;
    selectedNodeIds.clear();
    if (needsSource && branch.sourceNode) selectedNodeIds.add(branch.sourceNode.id);
    for (const n of [branch.layersNode, branch.rigNode, branch.exportNode]) selectedNodeIds.add(n.id);
    render();
    fitCanvas(true);
    if (branch.changed) hooks.changed();
    hooks.toast(needsSource
      ? tr('在「主立绘」上传原画，然后在分层节点点「派发主控 · 2.5D 拆层与绑骨」。', 'Upload artwork to Source Concept, then click Dispatch Live2D Layers & Rig on the layers node.')
      : branch.rigNode.data?.rigDoc
        ? tr('已定位当前角色的分层、绑骨和导出节点。', 'Showing the layers, rig and export nodes for this avatar.')
        : tr('检查分层参数，再点「派发主控 · 2.5D 拆层与绑骨」。', 'Check the layer settings, then click Dispatch Live2D Layers & Rig.'), 6500);
  }

  function setWorkspaceMode(mode) {
    const prevMode = activeMode;
    const workshop = ['rig', 'motion', 'expression'].includes(mode);
    activeMode = (workshop || mode === 'viewport' || mode === 'viewport2d') ? mode : 'canvas';
    const g = currentGraph();
    if (!workshop) g.activeWorkspace = activeMode;
    document.body.classList.toggle('node-graph-active', activeMode === 'canvas');
    document.body.classList.toggle('viewport-3d-active', activeMode === 'viewport');
    document.body.classList.toggle('viewport-2d-active', activeMode === 'viewport2d');
    for (const b of modeBar.querySelectorAll('.workspace-mode-btn')) {
      b.classList.toggle('active', b.dataset.wsMode === activeMode);
    }
    if (prevMode === 'viewport' && activeMode !== 'viewport') hooks.onLeaveViewport?.();
    if (prevMode === 'viewport2d' && activeMode !== 'viewport2d') hooks.onLeaveViewport2D?.();
    if (activeMode === 'canvas') {
      if (nodesLayer.childElementCount === 0 || pendingCanvasRender) {
        render();
      } else if (prevMode !== 'canvas' || svgEl.childElementCount === 0) {
        applyWorldTransform();
        requestAnimationFrame(() => renderEdges());
      }
    } else {
      closeQuickMenu();
      closeCtxMenu();
      if (activeMode === 'viewport2d') hooks.onEnterViewport2D?.();
      else if (activeMode === 'viewport') hooks.onEnterViewport?.();
    }
    hooks.workshopMode?.(activeMode);
  }

  modeBar.onclick = ev => {
    const b = ev.target.closest('.workspace-mode-btn');
    if (!b) return;
    if (b.dataset.wsMode === 'tripo') {
      window.morphogemDesktop?.switchTab?.('tripo');
      return;
    }
    if (b.dataset.wsMode === 'viewport2d' && selectedNodeIds.size === 1) {
      const g = currentGraph();
      const selected = connectedLive2DRigNode(g, [...selectedNodeIds][0]);
      if (selected?.rigNode) g.activeLive2DRigNodeId = selected.rigNode.id;
    }
    setWorkspaceMode(b.dataset.wsMode);
  };

  const modUI = initModAndSystemUI({
    getProject: () => hooks.get().project,
    onGroupChange: () => hooks.changed(),
    getSelectedNodeIds: () => [...selectedNodeIds],
    download: (blob, filename) => hooks.download?.(blob, filename),
    toast: msg => hooks.toast(msg),
    applyTemplate: presetKey => applyTemplateByKey(presetKey),
    confirmDialog: (title, msg) => askConfirmDialog(title, msg),
    onModsUpdated: () => {
      refreshTemplateSelect();
      render();
    },
  });

  $('#ngModsBtn').onclick = () => modUI.openDialog('installed');

  stageEl.addEventListener('dragover', ev => {
    if ([...(ev.dataTransfer?.items || [])].some(i => i.kind === 'file')) {
      ev.preventDefault();
    }
  });
  stageEl.addEventListener('drop', ev => {
    const f = ev.dataTransfer?.files?.[0];
    if (f && /\.mgmod$/i.test(f.name)) {
      ev.preventDefault();
      ev.stopPropagation();
      void modUI.importMgmodFile(f);
    }
  });

  void loadUserPresets();
  setWorkspaceMode('canvas');
  window.addEventListener('morphogem-clay-assembly-confirmed', () => render());

  return {
    render,
    clearBlobUrls,
    refreshOpenPreview: () => partModelPreview?.refreshIfOpen?.(),
    showAgentFlow: (visible = true) => agentFlow.show(visible),
    refreshAgentFlow: () => agentFlow.refresh(),
    chooseAgentInput: (type='source_image') => agentReference?.open(type),
    saveAgentInput: (file,type='source_image') => agentReference?.save(file,type) ?? Promise.resolve(false),
    agentInputPending: () => agentReference?.pending() ?? false,
    fitCanvas: () => fitCanvas(false),
    autoLayout: opts => autoLayoutCanvas(opts),
    resolveOverlaps: opts => resolveCanvasOverlaps(opts),
    setWorkspaceMode,
    openLive2DGraph,
    getLive2DQueue: live2dQueue.list,
    cancelLive2DJob: live2dQueue.cancel,
    getWorkspaceMode: () => activeMode,
  };
}
