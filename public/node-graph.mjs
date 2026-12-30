// Composable DAG Node-Graph workflow for arbitrary part extraction & per-part 3D generation.
import {safePath, sha256} from './mgem-project.mjs';
import {defaultDeliveryMode,modelSettings,projectSettings} from './agent-model-settings.mjs';
import {tr} from './i18n.mjs';
import {
  PROPORTION_ARCHETYPES,
  createProportionSpecFromArchetype,
  normalizeProportionSpec,
  proportionSpecStamp,
} from './proportion-mannequin.mjs';

export {PROPORTION_ARCHETYPES, createProportionSpecFromArchetype, normalizeProportionSpec, proportionSpecStamp};

export const GRAPH_VIEWS_6 = Object.freeze(['front', 'left', 'right', 'back', 'top', 'bottom']);
export const GRAPH_VIEWS_5 = Object.freeze(GRAPH_VIEWS_6.slice(0, 5));
export const GRAPH_VIEWS_4 = Object.freeze(['front', 'left', 'right', 'back']);
export const GRAPH_VIEWS_3 = Object.freeze(['front', 'side', 'back']);
export const BLENDER_MODEL_STAGES = Object.freeze(['clay', 'clay_assembly', 'coloring', 'material']);

export const AGY_MASTER_SESSION_META = Object.freeze({
  id: 'master',
  icon: '🧠',
  zh: '主控会话',
  en: 'Master Studio',
});

export const AGY_SESSION_STAGES = Object.freeze([
  {id: 'split', icon: '✂️', zh: '拆分图', en: 'Part Split'},
  {id: 'views', icon: '📐', zh: '做视图', en: 'Multi-Views'},
  {id: 'clay', icon: '🗿', zh: '做白模', en: 'Clay Model'},
  {id: 'uv_coloring', icon: '🎨', zh: '上色展UV', en: 'UV & Color'},
  {id: 'scoring', icon: '🎯', zh: '打分', en: '3D Scoring'},
]);
export const AGY_STAGE_IDS = Object.freeze(['split', 'views', 'clay', 'uv_coloring', 'scoring']);

export function shouldUseClayAssemblyStage(graph, modelNode) {
  if (!modelNode || modelNode.type !== 'blender_model') return false;
  if (modelNode.params?.enableClayAssembly === false) return false;
  if (modelNode.params?.enableClayAssembly === true) return true;
  return Boolean(graph?.nodes?.some(n => n.type === 'clay_assembly'));
}

export function effectiveThresholdForStage(scorerNode, stage = 'clay') {
  const p = scorerNode?.params || {};
  const fallback = Number.isFinite(Number(p.targetScore)) ? Math.max(50, Math.min(99, Number(p.targetScore))) : 88;
  if (!p.usePerStageThresholds) return fallback;
  const key = stage === 'coloring' ? 'coloringThreshold' : stage === 'material' ? 'materialThreshold' : 'clayThreshold';
  const val = Number(p[key]);
  return Number.isFinite(val) ? Math.max(50, Math.min(99, val)) : fallback;
}

export function getViewKeysForNode(node) {
  if (node?.type === 'balance_views') {
    const vc = Number(node.params?.viewCount);
    if (vc === 6) return GRAPH_VIEWS_6;
    if (vc === 5) return GRAPH_VIEWS_5;
    if (vc === 4) return GRAPH_VIEWS_4;
    return GRAPH_VIEWS_3;
  }
  if (node?.type === 'part_views' && Number(node.params?.viewCount) === 6) return GRAPH_VIEWS_6;
  return GRAPH_VIEWS_4;
}

export function computeViewsSignature(node) {
  if (!node || !['part_views', 'balance_views'].includes(node.type)) return '';
  return getViewKeysForNode(node)
    .map(k => `${k}:${node.data?.views?.[k]?.sha256 || ''}`)
    .join('|');
}

// Audit booleans are historical snapshots. Recheck current inputs and policy at every gate.
function auditThreshold(value) {
  return Number.isFinite(Number(value)) ? Math.max(60, Math.min(98, Number(value))) : 85;
}

export function splitAuditPassed(node) {
  const audit = node?.data?.splitAudit;
  const sha = node?.data?.image?.sha256;
  return Boolean(sha && audit?.imageSha256 === sha && !audit.hasHallucinatedBase && !audit.bomOverGrouped &&
    Number.isFinite(audit.score) && audit.score >= auditThreshold(node.params?.splitThreshold));
}

// Follow only this part's source chain. A different branch's guide (including the
// final assembly guide) must never become the reference for an unrelated part.
export function resolvePartBlueprint(graph, views) {
  if (!graph || views?.type !== 'part_views') return null;
  const source = incomingEdges(graph, views.id, 'source')[0];
  const design = source && getNode(graph, source.fromNode);
  if (design?.type !== 'part_design') return null;
  const whole = resolveUpstreamBalanceViewsNode(graph, design.id);
  if (!whole?.data?.confirmed || !getViewKeysForNode(whole).every(k => {
    const doc = whole.data.views?.[k];
    return doc?.path && doc.sha256;
  })) return null;
  const sourceEdge = incomingEdges(graph, whole.id, 'source')[0];
  const original = sourceEdge && getNode(graph, sourceEdge.fromNode);
  const sourceImage = original?.type === 'source_image' ? original : null;
  const boxes = normalizeGuideBboxes(design.params?.guideBboxes);
  const signature = JSON.stringify([whole.id, computeViewsSignature(whole), design.id,
    design.data?.image?.sha256, design.params?.partId, design.params?.mountBase, boxes,
    design.params?.sourceBbox, sourceImage?.data?.image?.sha256]);
  return {whole, design, sourceImage, boxes, signature};
}

export function viewsAuditFresh(node, graph) {
  const audit = node?.data?.viewsAudit;
  if (!audit?.viewsSignature || audit.viewsSignature !== computeViewsSignature(node)) return false;
  const blueprint = resolvePartBlueprint(graph, node);
  if (!blueprint) return !audit.blueprintSignature;
  return audit.blueprintSignature === blueprint.signature && Number.isFinite(audit.dimensionScores?.whole_model_consistency);
}

export function viewsAuditPassed(node, graph) {
  const audit = node?.data?.viewsAudit;
  return Boolean(viewsAuditFresh(node, graph) &&
    getViewKeysForNode(node).every(key => node.data.views?.[key]?.sha256) && !audit.hasFatalMisalignment &&
    Number.isFinite(audit.score) && audit.score >= auditThreshold(node.params?.viewsThreshold));
}

export function scorerPassed(node, graph = null) {
  const d = node?.data;
  if (!Number.isFinite(d?.currentScore) || d.quantRejected || d.aiAudit?.passedVerdict === false) return false;
  if (d.auditRequired && d.aiAudit?.passedVerdict !== true) return false;
  if (d.currentScore < effectiveThresholdForStage(node, d.evaluatedStage || 'clay')) return false;
  // A historical failure is reversible only if it was a threshold miss, not a veto.
  if (d.passed !== true && !(d.passed === false && d.currentScore < d.targetUsed)) return false;
  if (graph && d.completedStamp) {
    // Auto-advance changes the stage and editing a threshold changes the target, not the scored inputs.
    try {
      const previous = JSON.parse(d.completedStamp);
      const current = JSON.parse(nodeInputStamp(graph, node.id));
      if (previous[0] !== 'model_scorer' || previous[1] !== current[1] ||
          JSON.stringify(previous[4]) !== JSON.stringify(current[4]) ||
          JSON.stringify(previous[5] ?? []) !== JSON.stringify(current[5])) return false;
    } catch {
      return false;
    }
  }
  return true;
}

export function scorerAllStagesPassed(node, graph) {
  if (!scorerPassed(node, graph) || node.data.evaluatedStage !== 'material') return false;
  const model = resolveUpstreamMeshNode(graph, node.id);
  const done = model?.data?.completedStages;
  if (!done || (shouldUseClayAssemblyStage(graph, model) && !done.clay_assembly)) return false;
  return ['clay', 'coloring', 'material'].every(stage => {
    const score = model.data.stageScores?.[stage] ?? model.data.stageHistory?.[stage]?.score;
    return done[stage] && Number.isFinite(score) && score >= effectiveThresholdForStage(node, stage);
  });
}

export function normalizeNormalizedBbox(raw) {
  if (!Array.isArray(raw) || raw.length !== 4) return null;
  const nums = raw.map(v => Number(v));
  if (nums.some(v => !Number.isFinite(v))) return null;
  const clamp = v => Math.max(0, Math.min(1, v));
  const x0 = clamp(nums[0]);
  const y0 = clamp(nums[1]);
  const x1 = clamp(nums[2]);
  const y1 = clamp(nums[3]);
  if (x1 <= x0 + 0.01 || y1 <= y0 + 0.01) return null;
  return [x0, y0, x1, y1].map(v => Number(v.toFixed(4)));
}

export function normalizeGuideBboxes(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const out = {};
  for (const k of [...GRAPH_VIEWS_6, 'side']) {
    const nb = normalizeNormalizedBbox(raw[k]);
    if (nb) out[k] = nb;
  }
  return Object.keys(out).length ? out : null;
}

export const HEAD_BODY_RATIO_PRESETS = PROPORTION_ARCHETYPES;

export function resolveNumericHeadBodyRatio(presetVal, customVal = 6.8) {
  if (!presetVal || presetVal === 'keep') return null;
  const matched = PROPORTION_ARCHETYPES.find(a => a.id === presetVal);
  if (matched && matched.id !== 'custom' && matched.id !== 'keep') return matched.headRatio;
  if (presetVal === 'custom') {
    const c = Number(customVal);
    return Number.isFinite(c) ? Math.max(1.5, Math.min(9.5, c)) : 6.8;
  }
  const n = Number(presetVal);
  return Number.isFinite(n) && n >= 1.5 && n <= 9.5 ? n : null;
}

export function ensureGraphProportionSpec(graph) {
  if (!graph) return createProportionSpecFromArchetype('keep');
  graph.proportionSpec = normalizeProportionSpec(graph.proportionSpec, graph.headBodyRatio, graph.customHeadBodyRatio);
  graph.headBodyRatio = graph.proportionSpec.enabled ? graph.proportionSpec.archetype : 'keep';
  graph.customHeadBodyRatio = graph.proportionSpec.headRatio;
  return graph.proportionSpec;
}

export const NODE_SPECS = Object.freeze({
  source_image: {
    type: 'source_image',
    category: 'input',
    badge: '输入',
    defaultTitle: '主立绘（目标原画）',
    inputs: [],
    outputs: [{id: 'image', label: '主设计图', kind: 'image'}],
  },
  mask_ref: {
    type: 'mask_ref',
    category: 'input',
    badge: 'Mask遮罩',
    defaultTitle: 'Mask 分区遮罩图',
    inputs: [],
    outputs: [{id: 'mask', label: '部件 Mask', kind: 'mask'}],
  },
  style_ref: {
    type: 'style_ref',
    category: 'input',
    badge: '参考',
    defaultTitle: '画风参考立绘',
    inputs: [],
    outputs: [{id: 'style', label: '画风与上色', kind: 'style'}],
  },
  ratio_ref: {
    type: 'ratio_ref',
    category: 'input',
    badge: '旧版兼容',
    defaultTitle: '头身比参考图',
    inputs: [],
    outputs: [{id: 'ratio', label: '头身比例', kind: 'ratio'}],
  },
  proportion_guide: {
    type: 'proportion_guide',
    category: 'input',
    badge: '人体比例',
    defaultTitle: '人体比例参考（可选）',
    inputs: [],
    outputs: [{id: 'ratio', label: '体型比例标尺', kind: 'ratio'}],
  },
  agent_settings: {
    type:'agent_settings', category:'input', badge:'综合配置', defaultTitle:'综合建模配置', inputs:[], outputs:[],
  },
  auto_split: {
    type: 'auto_split',
    category: 'split',
    badge: '自动拆件',
    defaultTitle: 'AI 自动拆件规划 (BOM)',
    inputs: [
      {id: 'source', label: '主设计图', kind: 'image'},
      {id: 'guide', label: '整机正交多视图（推荐前置）', kind: 'guide'},
      {id: 'mask', label: 'Mask 遮罩（可选）', kind: 'mask'},
      {id: 'style', label: '画风参考（可选）', kind: 'style'},
    ],
    outputs: [{id: 'parts', label: '拆件 BOM 流', kind: 'image'}],
  },
  part_design: {
    type: 'part_design',
    category: 'design',
    badge: '拆分细化',
    defaultTitle: '拆分件与设计细化',
    inputs: [
      {id: 'source', label: '主设计图 / BOM', kind: 'image'},
      {id: 'guide', label: '整机正交多视图（可选）', kind: 'guide'},
      {id: 'mask', label: 'Mask 遮罩（可选）', kind: 'mask'},
      {id: 'style', label: '画风参考（可选）', kind: 'style'},
    ],
    outputs: [{id: 'image', label: '细化部件设计图', kind: 'image'}],
  },
  part_views: {
    type: 'part_views',
    category: 'views',
    badge: 'AI 拆图',
    defaultTitle: '新拆分部件',
    inputs: [
      {id: 'source', label: '主设计图', kind: 'image'},
      {id: 'mask', label: 'Mask 遮罩（可选）', kind: 'mask'},
      {id: 'style', label: '画风参考（可选）', kind: 'style'},
    ],
    outputs: [{id: 'views', label: '多方向视图', kind: 'views'}],
  },
  balance_views: {
    type: 'balance_views',
    category: 'views',
    badge: '整机视图',
    defaultTitle: '整机正交多视图（前置蓝图）',
    inputs: [
      {id: 'source', label: '主设计图', kind: 'image'},
      {id: 'style', label: '画风参考（可选）', kind: 'style'},
    ],
    outputs: [{id: 'guide', label: '整机正交多视图', kind: 'guide'}],
  },
  blender_model: {
    type: 'blender_model',
    category: 'blender',
    badge: 'Blender建模',
    defaultTitle: 'BlenderMCP 三阶建模',
    inputs: [
      {id: 'views', label: '多方向正交视图', kind: 'views'},
      {id: 'style', label: '材质参考（可选）', kind: 'style'},
    ],
    outputs: [{id: 'mesh', label: '部件 3D 网格', kind: 'mesh'}],
  },
  model_scorer: {
    type: 'model_scorer',
    category: 'scorer',
    badge: '闭环打分',
    defaultTitle: '三维质量打分与阈值闭环',
    inputs: [
      {id: 'mesh', label: '待检视 3D 模型', kind: 'mesh'},
      {id: 'views', label: '基准多视图（可选）', kind: 'views'},
    ],
    outputs: [{id: 'mesh', label: '达标 3D 网格', kind: 'mesh'}],
  },
  tripo_mesh: {
    type: 'tripo_mesh',
    category: 'mesh',
    badge: '可选Tripo',
    defaultTitle: 'Tripo 3D 建模（可选）',
    inputs: [{id: 'views', label: '四方向视图', kind: 'views'}],
    outputs: [{id: 'mesh', label: '部件 3D 网格', kind: 'mesh'}],
  },
  tripo_retexture: {
    type: 'tripo_retexture',
    category: 'mesh',
    badge: 'UV·上色',
    defaultTitle: 'UV 重展开与贴图上色',
    inputs: [
      {id: 'mesh', label: '输入 3D 网格', kind: 'mesh'},
      {id: 'views', label: '上色四视图（可选）', kind: 'views'},
    ],
    outputs: [{id: 'mesh', label: '已上色 3D 网格', kind: 'mesh'}],
  },
  model_preview: {
    type: 'model_preview',
    category: 'preview',
    badge: '白模预览',
    defaultTitle: '单件视图与白模预览',
    inputs: [
      {id: 'mesh', label: '待检视 3D 网格', kind: 'mesh'},
      {id: 'views', label: '对照多视图（可选）', kind: 'views'},
    ],
    outputs: [{id: 'mesh', label: '透传 3D 网格', kind: 'mesh'}],
  },
  clay_assembly: {
    type: 'clay_assembly',
    category: 'clay_assembly',
    badge: '白模拼接',
    defaultTitle: '白模预拼接对位（保持分件）',
    inputs: [
      {id: 'meshes', label: '各部件白模（可多连）', kind: 'mesh', multi: true},
      {id: 'guide', label: '三视图参考尺（可选）', kind: 'guide'},
    ],
    outputs: [{id: 'mesh', label: '已对位分件组（不合并）', kind: 'mesh'}],
  },
  assembly_export: {
    type: 'assembly_export',
    category: 'output',
    badge: '合体导出',
    defaultTitle: '3D 合体对位与最终导出',
    inputs: [
      {id: 'meshes', label: '部件网格（可多连）', kind: 'mesh', multi: true},
      {id: 'guide', label: '三视图参考尺', kind: 'guide'},
    ],
    outputs: [],
  },
  live2d_layers: {
    type: 'live2d_layers',
    category: 'live2d',
    badge: '2.5D拆层',
    defaultTitle: '2.5D 像素锁定分层',
    inputs: [
      {id: 'source', label: '主设计图', kind: 'image'},
      {id: 'style', label: '画风参考（可选）', kind: 'style'},
    ],
    outputs: [{id: 'layers2d', label: '2.5D 分层图层', kind: 'layers2d'}],
  },
  live2d_rig: {
    type: 'live2d_rig',
    category: 'live2d',
    badge: '2.5D绑骨',
    defaultTitle: '2.5D 绑骨与光流转头',
    inputs: [{id: 'layers2d', label: '2.5D 分层图层', kind: 'layers2d'}],
    outputs: [{id: 'rig2d', label: '2.5D 可动皮套模型', kind: 'rig2d'}],
  },
  live2d_export: {
    type: 'live2d_export',
    category: 'output',
    badge: '2.5D导出',
    defaultTitle: 'Cubism PSD 与皮套导出',
    inputs: [{id: 'rig2d', label: '2.5D 可动皮套模型', kind: 'rig2d'}],
    outputs: [],
  },
});

const VALID_LIVE2D_MORPHOLOGIES = new Set(['humanoid', 'chibi', 'blob', 'quadruped', 'mecha', 'floating']);

const uid = prefix => `${prefix}_${crypto.randomUUID().slice(0, 8)}`;

export function defaultPlacementForPartName(name = '', index = 0, ratioNumeric = null, totalHeight = 1.65) {
  const n = String(name).toLowerCase();
  const r = Number.isFinite(ratioNumeric) && ratioNumeric >= 1.5 ? ratioNumeric : 6.6;
  const h = Number.isFinite(totalHeight) && totalHeight > 0.1 ? totalHeight : 1.65;
  const headH = h / r;
  const bodyH = Math.max(0.15, h - headH * 0.82);

  if (/裸脸|裸头|脸|面部|head|face/.test(n) && !/发|hair/.test(n)) return [0, 0, Number((h - headH * 0.5).toFixed(3))];
  if (/发|hair|头饰|帽|冠/.test(n)) return [0, 0, Number((h - headH * 0.52).toFixed(3))];
  if (/上衣|上身|上半身|胸甲|披风|upper/.test(n)) return [0, 0, Number((bodyH * 0.76).toFixed(3))];
  if (/下裙|下装|下半身|裤|腿|靴|skirt|lower/.test(n)) return [0, 0, Number((bodyH * 0.34).toFixed(3))];
  if (/翼|翅膀|背饰|法环|光环|wing/.test(n)) return [0, 0.16, Number((bodyH * 0.75).toFixed(3))];
  if (/剑|刀|枪|弓|杖|盾|武器|weapon/.test(n)) return [0.55, 0, Number((h * 0.52).toFixed(3))];
  if (/身|体|服装|汉服|素体|body|char/.test(n)) return [0, 0, Number((bodyH * 0.5).toFixed(3))];
  return [index * 0.02, 0, Number((h * 0.52).toFixed(3))];
}

export function defaultHeightForPartName(name = '', ratioNumeric = null, totalHeight = 1.65) {
  const n = String(name).toLowerCase();
  const r = Number.isFinite(ratioNumeric) && ratioNumeric >= 1.5 ? ratioNumeric : 6.6;
  const h = Number.isFinite(totalHeight) && totalHeight > 0.1 ? totalHeight : 1.65;
  const headH = h / r;
  const bodyH = Math.max(0.15, h - headH * 0.82);

  if (/裸脸|裸头|脸|面部|head|face/.test(n) && !/发|hair/.test(n)) return Number(headH.toFixed(3));
  if (/发|hair/.test(n)) return Number(Math.min(h * 0.82, headH * (r <= 3.5 ? 1.35 : 2.3)).toFixed(3));
  if (/帽|冠|头饰/.test(n)) return Number((headH * 1.1).toFixed(3));
  if (/上衣|上身|上半身|upper/.test(n)) return Number((bodyH * 0.54).toFixed(3));
  if (/下裙|下装|下半身|skirt|lower/.test(n)) return Number((bodyH * 0.68).toFixed(3));
  if (/翼|翅膀|wing/.test(n)) return Number((h * 0.80).toFixed(3));
  if (/剑|刀|枪|弓|杖|武器|weapon/.test(n)) return Number((h * 0.70).toFixed(3));
  if (/身|体|服装|汉服|素体|body/.test(n)) return Number(bodyH.toFixed(3));
  return 1.0;
}

export function resolveGraphHeadBodyRatio(graph) {
  if (!graph) return null;
  if (graph.proportionSpec && typeof graph.proportionSpec === 'object') {
    const ps = normalizeProportionSpec(graph.proportionSpec, graph.headBodyRatio, graph.customHeadBodyRatio);
    if (ps.enabled) return ps.headRatio;
  }
  const gRatio = resolveNumericHeadBodyRatio(graph.headBodyRatio, graph.customHeadBodyRatio);
  if (gRatio) return gRatio;
  const bal = (graph.nodes || []).find(n => n.type === 'balance_views');
  if (bal?.params?.headBodyRatio) {
    const bRatio = resolveNumericHeadBodyRatio(bal.params.headBodyRatio, bal.params.customHeadBodyRatio);
    if (bRatio) return bRatio;
  }
  for (const n of graph.nodes || []) {
    if (n.type === 'part_views' && n.params?.headBodyRatio && n.params.headBodyRatio !== 'keep') {
      const pRatio = resolveNumericHeadBodyRatio(n.params.headBodyRatio, n.params.customHeadBodyRatio);
      if (pRatio) return pRatio;
    }
  }
  return null;
}

export function createNode(type, x = 80, y = 80, overrides = {}) {
  const spec = NODE_SPECS[type];
  if (!spec) throw Error(`未知节点类型: ${type}`);
  const id = overrides.id || uid(type);
  const base = {id, type, x: Math.round(x), y: Math.round(y), params: {}, data: {}};

  if (type === 'source_image' || type === 'mask_ref' || type === 'style_ref' || type === 'ratio_ref') {
    base.params = {
      title: overrides.title || spec.defaultTitle,
      note: overrides.note || (
        type === 'style_ref'
          ? '参考此图的赛璐璐/二次元上色质感与线条细节'
          : type === 'mask_ref'
            ? '白色/涂色高亮区域代表要拆出的目标部件（支持多色 ID Mask 分区）'
            : ''
      ),
    };
    base.data = {image: null}; // { path, filename, mime, sha256, width, height }
  } else if (type === 'proportion_guide') {
    base.params = {
      title: overrides.title || spec.defaultTitle,
      note: overrides.note || '',
    };
    base.data = {};
  } else if (type === 'agent_settings') {
    base.params = {title:spec.defaultTitle,...modelSettings(overrides)};
  } else if (type === 'auto_split') {
    base.params = {
      title: overrides.title || spec.defaultTitle,
      splitStrategy: ['auto', 'hard_surface_bom', 'character_parts'].includes(overrides.splitStrategy)
        ? overrides.splitStrategy
        : 'auto',
      maxParts: Number.isInteger(overrides.maxParts) ? Math.max(1, Math.min(24, overrides.maxParts)) : 6,
      defaultViews: Number(overrides.defaultViews) === 4 ? 4 : 6,
      targetScore: Number.isFinite(Number(overrides.targetScore)) ? Math.max(60, Math.min(98, Number(overrides.targetScore))) : 88,
      enableSplitAudit: overrides.enableSplitAudit !== undefined ? Boolean(overrides.enableSplitAudit) : true,
      splitAuditThreshold: Number.isFinite(Number(overrides.splitAuditThreshold))
        ? Math.max(60, Math.min(98, Number(overrides.splitAuditThreshold)))
        : 85,
      enableViewsAudit: overrides.enableViewsAudit !== undefined ? Boolean(overrides.enableViewsAudit) : true,
      viewsAuditThreshold: Number.isFinite(Number(overrides.viewsAuditThreshold))
        ? Math.max(60, Math.min(98, Number(overrides.viewsAuditThreshold)))
        : 85,
      splitPrompt: overrides.splitPrompt || '',
      autoSpawnNodes: overrides.autoSpawnNodes !== false,
    };
    base.data = {
      bomParts: Array.isArray(overrides.bomParts) ? structuredClone(overrides.bomParts) : [],
      summaryNote: overrides.summaryNote || '',
      spawnedBranches: [],
      completedStamp: '',
    };
  } else if (type === 'part_design') {
    base.params = {
      partId: overrides.partId || '',
      partName: overrides.partName || '新拆分部件',
      surfaceType: ['general', 'hard_surface', 'organic'].includes(overrides.surfaceType) ? overrides.surfaceType : 'general',
      symmetryX: Boolean(overrides.symmetryX),
      requireConfirm: Boolean(overrides.requireConfirm),
      enableSplitAudit: Boolean(overrides.enableSplitAudit),
      splitThreshold: Number.isFinite(Number(overrides.splitThreshold)) ? Math.max(60, Math.min(98, Number(overrides.splitThreshold))) : 85,
      mountBase: String(overrides.mountBase || '').trim(),
      sourceBbox: normalizeNormalizedBbox(overrides.sourceBbox),
      guideBboxes: normalizeGuideBboxes(overrides.guideBboxes),
      splitHint: overrides.splitHint || '',
      refinePrompt: overrides.refinePrompt || '',
      refineMode: ['keep_silhouette', 'enhance_detail', 'redesign_structure'].includes(overrides.refineMode) ? overrides.refineMode : 'enhance_detail',
      resolution: overrides.resolution === 2048 ? 2048 : 1024,
      maskMode: overrides.maskMode || 'auto', // 'auto' | 'white' | 'alpha' | 'color'
      maskColor: overrides.maskColor || '#ff2d55',
      maskNote: overrides.maskNote || '',
    };
    base.data = {
      maskImage: null,
      image: null, // active revision { path, filename, mime, sha256, width, height }
      revisions: [], // [{ id, label, note, createdAt, path, filename, mime, sha256, width, height }]
      selectedRevisionId: '',
      confirmed: Boolean(overrides.confirmed),
      confirmedRevisionId: '',
      splitAudit: null,
      splitAuditHistory: [],
      completedStamp: '',
    };
  } else if (type === 'blender_model') {
    base.params = {
      title: overrides.title || spec.defaultTitle,
      partId: overrides.partId || '',
      stage: BLENDER_MODEL_STAGES.includes(overrides.stage) ? overrides.stage : 'clay',
      enableClayAssembly: overrides.enableClayAssembly !== undefined ? Boolean(overrides.enableClayAssembly) : true,
      modelingMode: ['procedural_bmesh', 'subd_hard_surface', 'hybrid'].includes(overrides.modelingMode)
        ? overrides.modelingMode
        : 'procedural_bmesh',
      symmetryX: Boolean(overrides.symmetryX),
      subdivLevels: Number.isInteger(overrides.subdivLevels) ? Math.max(0, Math.min(3, overrides.subdivLevels)) : 2,
      bevelWidth: Number.isFinite(Number(overrides.bevelWidth)) ? Math.max(0, Math.min(0.05, Number(overrides.bevelWidth))) : 0.004,
      uvResolution: Number(overrides.uvResolution) === 2048 ? 2048 : 1024,
      dualScaleAo: overrides.dualScaleAo !== false,
      residualProjection: overrides.residualProjection !== false,
      modelingNote: overrides.modelingNote || '',
    };
    base.data = {
      completedStages: {clay: false, clay_assembly: false, coloring: false, material: false},
      stageScores: {clay: null, clay_assembly: null, coloring: null, material: null},
      stageHistory: {clay: null, clay_assembly: null, coloring: null, material: null},
      builderScript: '',
      candidates: [],
      selectedId: '',
      completedStamp: '',
      runtimeStatus: '',
    };
  } else if (type === 'model_scorer') {
    const defTarget = Number.isFinite(Number(overrides.targetScore)) ? Math.max(50, Math.min(99, Number(overrides.targetScore))) : 88;
    base.params = {
      title: overrides.title || spec.defaultTitle,
      targetScore: defTarget,
      clayThreshold: Number.isFinite(Number(overrides.clayThreshold)) ? Number(overrides.clayThreshold) : defTarget,
      coloringThreshold: Number.isFinite(Number(overrides.coloringThreshold)) ? Number(overrides.coloringThreshold) : Math.max(60, defTarget - 2),
      materialThreshold: Number.isFinite(Number(overrides.materialThreshold)) ? Number(overrides.materialThreshold) : defTarget,
      usePerStageThresholds: Boolean(overrides.usePerStageThresholds),
      maxIterations: Number.isInteger(overrides.maxIterations) ? Math.max(1, Math.min(12, overrides.maxIterations)) : 5,
      autoAdvanceStage: overrides.autoAdvanceStage !== false,
    };
    base.data = {
      evaluatedStage: '',
      currentScore: null,
      targetUsed: defTarget,
      passed: false,
      allStagesPassed: false,
      iteration: 0,
      metrics: null,
      defects: [],
      surfaceDefects: [],
      boardImage: null,
      history: [],
      aiAudit: null,
      completedStamp: '',
      runtimeStatus: '',
    };
  } else if (type === 'part_views') {
    base.params = {
      partName: overrides.partName || '新部件',
      promptHint: overrides.promptHint || '',
      pose: overrides.pose || 't', // 't' | 'a' | 'natural'
      viewCount: Number(overrides.viewCount) === 6 ? 6 : 4, // 4 | 6
      resolution: overrides.resolution === 2048 ? 2048 : 1024,
      requireConfirm: Boolean(overrides.requireConfirm),
      enableViewsAudit: Boolean(overrides.enableViewsAudit),
      viewsThreshold: Number.isFinite(Number(overrides.viewsThreshold))
        ? Math.max(60, Math.min(98, Number(overrides.viewsThreshold)))
        : 85,
      headBodyRatio: overrides.headBodyRatio || 'keep',
      customHeadBodyRatio: Number.isFinite(overrides.customHeadBodyRatio) ? overrides.customHeadBodyRatio : 6.8,
      maskMode: overrides.maskMode || 'auto', // 'auto' | 'white' | 'alpha' | 'color'
      maskColor: overrides.maskColor || '#ff2d55',
      maskNote: overrides.maskNote || '',
    };
    base.data = {
      maskImage: null,
      views: {front: null, left: null, right: null, back: null, top: null, bottom: null},
      confirmed: Boolean(overrides.confirmed),
      viewsAudit: null,
      viewsAuditHistory: [],
      completedStamp: '',
    };
  } else if (type === 'balance_views') {
    const keys = getViewKeysForNode({type, params: overrides});
    const viewCount = keys.length;
    base.params = {
      partName: overrides.partName || (viewCount === 5 ? '整机正交视图 / Whole-Model Views' : '全身比例参考三视图'),
      promptHint: overrides.promptHint || (viewCount === 5 ? '' : '用于最终 3D 合体时的全身比例对齐参考'),
      pose: overrides.pose || (viewCount === 5 ? 'natural' : 't'),
      viewCount,
      resolution: overrides.resolution === 2048 ? 2048 : 1024,
      requireConfirm: Boolean(overrides.requireConfirm),
      enableViewsAudit: Boolean(overrides.enableViewsAudit),
      viewsThreshold: Number.isFinite(Number(overrides.viewsThreshold))
        ? Math.max(60, Math.min(98, Number(overrides.viewsThreshold)))
        : 85,
      headBodyRatio: overrides.headBodyRatio || 'keep',
      customHeadBodyRatio: Number.isFinite(overrides.customHeadBodyRatio) ? overrides.customHeadBodyRatio : 6.8,
    };
    base.data = {
      views: Object.fromEntries(keys.map(k => [k, null])),
      confirmed: Boolean(overrides.confirmed),
      viewsAudit: null,
      viewsAuditHistory: [],
      completedStamp: '',
    };
  } else if (type === 'tripo_mesh') {
    const quality = overrides.quality === 'smart' ? 'smart' : 'high';
    base.params = {
      title: overrides.title || spec.defaultTitle,
      quality, // 'high' | 'smart'
      aiModel: overrides.aiModel || (quality === 'smart' ? 'P2.0' : 'H3.5'),
      smartTopology: overrides.smartTopology === 'triangle' ? 'triangle' : 'quad',
      smartUv: overrides.smartUv !== undefined ? Boolean(overrides.smartUv) : true,
      autoRetexture: overrides.autoRetexture !== undefined ? Boolean(overrides.autoRetexture) : true,
      polyFaces: Number.isInteger(overrides.polyFaces) ? overrides.polyFaces : (quality === 'smart' ? 20000 : 2000000),
      textureSize: overrides.textureSize === 8192 ? 8192 : 4096,
      pbr: overrides.pbr !== false,
      removeLighting: Boolean(overrides.removeLighting),
      candidateCount: [1, 2, 3, 4].includes(overrides.candidateCount) ? overrides.candidateCount : 1,
    };
    base.data = {
      candidates: [],
      selectedId: '',
      completedStamp: '',
      runtimeStatus: '',
    };
  } else if (type === 'tripo_retexture') {
    base.params = {
      title: overrides.title || spec.defaultTitle,
      smartUv: overrides.smartUv !== undefined ? Boolean(overrides.smartUv) : true,
      retexture: overrides.retexture !== undefined ? Boolean(overrides.retexture) : true,
      textureSize: overrides.textureSize === 8192 ? 8192 : 4096,
      pbr: overrides.pbr !== false,
      removeLighting: overrides.removeLighting !== undefined ? Boolean(overrides.removeLighting) : true,
    };
    base.data = {
      candidates: [],
      selectedId: '',
      completedStamp: '',
      runtimeStatus: '',
    };
  } else if (type === 'model_preview') {
    base.params = {
      title: overrides.title || spec.defaultTitle,
      defaultShading: overrides.defaultShading === 'textured' || overrides.defaultShading === 'wireframe' ? overrides.defaultShading : 'clay',
    };
    base.data = {};
  } else if (type === 'clay_assembly') {
    base.params = {
      title: overrides.title || spec.defaultTitle,
      shadingPreview: overrides.shadingPreview === 'part_clay' ? 'part_clay' : 'clay',
      checkClipping: overrides.checkClipping !== false,
      assemblyNote: overrides.assemblyNote || '',
    };
    base.data = {
      confirmed: Boolean(overrides.confirmed),
      previewImage: null,
      summaryNote: '',
      completedStamp: '',
      runtimeStatus: '',
    };
  } else if (type === 'assembly_export') {
    base.params = {
      title: overrides.title || spec.defaultTitle,
      materialMode: overrides.materialMode === 'mtoon' ? 'mtoon' : 'pbr',
      targetHeight: Number.isFinite(overrides.targetHeight) ? overrides.targetHeight : 1.7,
    };
    base.data = {
      exportRecord: null,
    };
  } else if (type === 'live2d_layers') {
    base.params = {
      partName: overrides.partName || '2.5D 角色分层',
      characterId: overrides.characterId || 'my-character',
      morphology: VALID_LIVE2D_MORPHOLOGIES.has(overrides.morphology) ? overrides.morphology : 'humanoid',
      canvasWidth: Number.isFinite(overrides.canvasWidth) && overrides.canvasWidth >= 256 ? Math.round(overrides.canvasWidth) : 1024,
      canvasHeight: Number.isFinite(overrides.canvasHeight) && overrides.canvasHeight >= 256 ? Math.round(overrides.canvasHeight) : 1024,
      expressions: Array.isArray(overrides.expressions) ? [...overrides.expressions] : ['happy', 'surprised', 'angry', 'shy'],
      enableMultiView: overrides.enableMultiView !== undefined ? Boolean(overrides.enableMultiView) : true,
      enableLighting: overrides.enableLighting !== undefined ? Boolean(overrides.enableLighting) : false,
      promptHint: overrides.promptHint || '',
    };
    base.data = {
      masterImage: null,
      layers: [],
      multiView: null,
      lighting: null,
      alignReport: null,
      completedStamp: '',
    };
  } else if (type === 'live2d_rig') {
    base.params = {
      title: overrides.title || spec.defaultTitle,
      enablePhysics: overrides.enablePhysics !== undefined ? Boolean(overrides.enablePhysics) : true,
      enableLipSync: overrides.enableLipSync !== undefined ? Boolean(overrides.enableLipSync) : true,
      enableAutoBlink: overrides.enableAutoBlink !== undefined ? Boolean(overrides.enableAutoBlink) : true,
      presetNotes: overrides.presetNotes || '',
    };
    base.data = {
      rigDoc: null,
      headMorphDoc: null,
      manifestDoc: null,
      audit: null,
      completedStamp: '',
      runtimeStatus: '',
    };
  } else if (type === 'live2d_export') {
    base.params = {
      title: overrides.title || spec.defaultTitle,
      exportPsd: overrides.exportPsd !== undefined ? Boolean(overrides.exportPsd) : true,
      exportRigBundle: overrides.exportRigBundle !== undefined ? Boolean(overrides.exportRigBundle) : true,
    };
    base.data = {
      exportRecord: null,
    };
  }
  return base;
}

/**
 * Estimates rendered DOM width & height for any node card (expanded or collapsed/compact)
 * so auto-layout and spawn routines never stack cards on top of each other.
 */
export function estimateNodeSize(node, {compact = false} = {}) {
  const type = node?.type || 'part_views';
  const width = (type === 'source_image' || type === 'style_ref' || type === 'ratio_ref')
    ? 280
    : type === 'part_design'
      ? 326
      : type === 'clay_assembly'
        ? 324
        : type === 'assembly_export'
          ? 330
          : 316;

  if (type === 'agent_settings') return {width: 326, height: 640};
  if (type === 'proportion_guide') return {width: 296, height: (compact || node?.params?.collapsed) ? 248 : 405};
  const isCompact = Boolean(compact || node?.params?.collapsed);
  if (type === 'live2d_layers') return {width, height: isCompact ? 285 : 570};
  if (type === 'live2d_rig') return {width, height: isCompact ? 340 : 440};
  if (type === 'live2d_export') return {width, height: isCompact ? 310 : 410};
  if (isCompact) {
    if (type === 'source_image' || type === 'style_ref' || type === 'ratio_ref' || type === 'mask_ref') {
      return {width, height: 265};
    }
    if (type === 'auto_split') return {width, height: 260};
    if (type === 'part_design') return {width, height: node?.data?.splitAudit ? 410 : 345};
    if (type === 'part_views') {
      const vaExtra = node?.data?.viewsAudit ? 120 : (node?.params?.enableViewsAudit ? 48 : 0);
      return {width, height: (Number(node?.params?.viewCount) === 6 ? 355 : 270) + vaExtra};
    }
    if (type === 'balance_views') {
      const vaExtra = node?.data?.viewsAudit ? 120 : (node?.params?.enableViewsAudit ? 48 : 0);
      return {width, height: (getViewKeysForNode(node).length >= 5 ? 375 : 325) + vaExtra};
    }
    if (type === 'blender_model') return {width, height: 245};
    if (type === 'model_scorer') return {width, height: node?.data?.boardImage ? 335 : 225};
    if (type === 'tripo_mesh' || type === 'tripo_retexture') return {width, height: 215};
    if (type === 'model_preview') return {width, height: 235};
    if (type === 'clay_assembly') return {width, height: 260};
    if (type === 'assembly_export') return {width, height: 245};
    return {width, height: 240};
  }

  if (type === 'source_image') return {width, height: 310};
  if (type === 'style_ref' || type === 'ratio_ref') return {width, height: 365};
  if (type === 'mask_ref') return {width, height: node?.data?.image ? 450 : 375};
  if (type === 'auto_split') {
    const bomLen = Array.isArray(node?.data?.bomParts) ? node.data.bomParts.length : 0;
    return {width, height: 565 + Math.min(12, bomLen) * 32};
  }
  if (type === 'part_design') {
    const hasImg = Boolean(node?.data?.image?.path);
    const hasRevs = Array.isArray(node?.data?.revisions) && node.data.revisions.length > 0;
    const auditExtra = node?.data?.splitAudit ? 185 : (node?.params?.enableSplitAudit ? 64 : 0);
    const mountExtra = node?.params?.mountBase ? 28 : 0;
    return {width, height: (hasImg ? 790 : 650) + (hasRevs ? 34 : 0) + auditExtra + mountExtra};
  }
  if (type === 'part_views') {
    const is6 = Number(node?.params?.viewCount) === 6;
    const vaExtra = node?.data?.viewsAudit ? 185 : (node?.params?.enableViewsAudit ? 105 : 0);
    return {width, height: (is6 ? 710 : 600) + vaExtra};
  }
  if (type === 'balance_views') {
    const vc = Number(node?.params?.viewCount);
    const baseH = vc === 6 || vc === 5 ? 745 : vc === 4 ? 635 : 610;
    const vaExtra = node?.data?.viewsAudit ? 185 : (node?.params?.enableViewsAudit ? 105 : 0);
    return {width, height: baseH + (node?.params?.requireConfirm ? 48 : 0) + vaExtra};
  }
  if (type === 'blender_model') return {width, height: 515};
  if (type === 'model_scorer') return {width, height: node?.data?.boardImage ? 640 : 475};
  if (type === 'tripo_mesh') return {width, height: 615};
  if (type === 'tripo_retexture') return {width, height: 445};
  if (type === 'model_preview') return {width, height: 320};
  if (type === 'clay_assembly') return {width, height: node?.data?.previewImage ? 545 : 445};
  if (type === 'assembly_export') return {width, height: 420};
  return {width, height: 480};
}

function resolveNodeDim(node, measuredSizes, compact) {
  const est = estimateNodeSize(node, {compact});
  if (measuredSizes && typeof measuredSizes.get === 'function') {
    const m = measuredSizes.get(node.id);
    if (m && Number.isFinite(m.width) && Number.isFinite(m.height) && m.width > 80 && m.height > 60) {
      return {width: Math.ceil(m.width), height: Math.ceil(m.height)};
    }
  }
  return est;
}

/**
 * Sweeps nodes top-to-bottom and pushes down any vertically colliding cards sharing an X band
 * without disturbing custom horizontal column arrangement.
 */
export function resolveNodeOverlaps(graph, {measuredSizes = null, compact = false, minGapY = 38} = {}) {
  const nodes = Array.isArray(graph?.nodes) ? graph.nodes : [];
  if (nodes.length < 2) return 0;

  const sorted = [...nodes].sort((a, b) => (a.y - b.y) || (a.x - b.x) || String(a.id).localeCompare(String(b.id)));
  const placed = [];
  let movedCount = 0;

  for (const node of sorted) {
    const dim = resolveNodeDim(node, measuredSizes, compact);
    let nextY = Math.round(Number(node.y) || 0);
    for (const prev of placed) {
      const overlapX = Math.min(node.x + dim.width, prev.x + prev.w) - Math.max(node.x, prev.x);
      if (overlapX > 16) {
        const minAllowedY = prev.y + prev.h + minGapY;
        if (nextY < minAllowedY) {
          nextY = minAllowedY;
        }
      }
    }
    if (nextY !== Math.round(Number(node.y) || 0)) {
      node.y = nextY;
      movedCount++;
    }
    placed.push({x: node.x, y: node.y, w: dim.width, h: dim.height});
  }
  return movedCount;
}

/**
 * Organizes the entire node graph into clean, zero-overlap topological columns & horizontal part lanes.
 * Respects BOM order when `auto_split` is present and real DOM dimensions when `measuredSizes` is passed.
 */
export function autoLayoutNodeGraph(graph, {measuredSizes = null, compact = false, colGap = 76, rowGap = 44} = {}) {
  const nodes = Array.isArray(graph?.nodes) ? graph.nodes : [];
  if (!nodes.length) return graph;

  const sizeOf = n => resolveNodeDim(n, measuredSizes, compact);
  const visited = new Set();

  // 1. Left Reference Column (`x = 50`)
  const refOrder = ['source_image', 'proportion_guide', 'agent_settings', 'mask_ref', 'style_ref', 'ratio_ref'];
  const refNodes = nodes
    .filter(n => refOrder.includes(n.type))
    .sort((a, b) => (refOrder.indexOf(a.type) - refOrder.indexOf(b.type)) || (a.y - b.y));

  let refY = 50;
  let refMaxW = 280;
  for (const rn of refNodes) {
    const sz = sizeOf(rn);
    rn.x = 50;
    rn.y = Math.round(refY);
    refY += sz.height + Math.min(rowGap, 36);
    refMaxW = Math.max(refMaxW, sz.width);
    visited.add(rn.id);
  }

  // 1.5 Stage 0 Upstream Whole-Model Orthographic Views Column (when wired to auto_split or part_design)
  const upstreamBalanceNodes = nodes
    .filter(n => isUpstreamWholeViewsNode(graph, n.id))
    .sort((a, b) => (a.y - b.y) || String(a.id).localeCompare(String(b.id)));
  const wholeViewsX = refNodes.length ? (50 + refMaxW + colGap) : 50;
  let wholeViewsMaxW = 0;
  for (const bn of upstreamBalanceNodes) {
    bn.x = Math.round(wholeViewsX);
    wholeViewsMaxW = Math.max(wholeViewsMaxW, sizeOf(bn).width);
    visited.add(bn.id);
  }

  // 2. Stage 0 Auto-Split Column (if present)
  const autoSplitNodes = nodes
    .filter(n => n.type === 'auto_split')
    .sort((a, b) => (a.y - b.y) || String(a.id).localeCompare(String(b.id)));
  const autoSplitX = upstreamBalanceNodes.length
    ? Math.round(wholeViewsX + wholeViewsMaxW + colGap)
    : refNodes.length
      ? (50 + refMaxW + colGap)
      : 50;
  let autoMaxW = 0;
  for (const an of autoSplitNodes) {
    an.x = Math.round(autoSplitX);
    autoMaxW = Math.max(autoMaxW, sizeOf(an).width);
    visited.add(an.id);
  }

  const partStartX = autoSplitNodes.length
    ? Math.round(autoSplitX + autoMaxW + colGap)
    : upstreamBalanceNodes.length
      ? Math.round(wholeViewsX + wholeViewsMaxW + colGap)
      : refNodes.length
        ? Math.round(50 + refMaxW + colGap)
        : 50;

  // 3. Determine active stage columns for horizontal part lanes
  const stageOf = n => {
    if (n.type === 'part_design') return 'design';
    if (n.type === 'part_views' || n.type === 'balance_views' || n.type === 'live2d_layers') return 'views';
    if (n.type === 'blender_model' || n.type === 'tripo_mesh' || n.type === 'live2d_rig') return 'mesh';
    if (n.type === 'model_scorer' || n.type === 'tripo_retexture' || n.type === 'live2d_export') return 'post';
    if (n.type === 'model_preview') return 'preview';
    return 'extra';
  };
  const stageOrder = ['design', 'views', 'mesh', 'post', 'preview'];
  const activeStages = stageOrder.filter(st => nodes.some(n => stageOf(n) === st));
  const colX = {};
  let cx = partStartX;
  for (const st of activeStages) {
    colX[st] = Math.round(cx);
    const maxW = Math.max(316, ...nodes.filter(n => stageOf(n) === st).map(n => sizeOf(n).width));
    cx += maxW + colGap;
  }

  // 4. Build ordered part roots (BOM order first, then existing Y order)
  const bomDesignOrder = new Map();
  let bomRank = 0;
  for (const an of autoSplitNodes) {
    for (const br of an.data?.spawnedBranches || []) {
      if (br?.designNodeId && !bomDesignOrder.has(br.designNodeId)) {
        bomDesignOrder.set(br.designNodeId, bomRank++);
      }
    }
  }
  const designRoots = nodes
    .filter(n => n.type === 'part_design' && !visited.has(n.id))
    .sort((a, b) => {
      const ra = bomDesignOrder.has(a.id) ? bomDesignOrder.get(a.id) : 99999;
      const rb = bomDesignOrder.has(b.id) ? bomDesignOrder.get(b.id) : 99999;
      return (ra - rb) || (a.y - b.y) || String(a.id).localeCompare(String(b.id));
    });

  const standaloneViewRoots = nodes
    .filter(n => {
      if (n.type !== 'part_views' || visited.has(n.id)) return false;
      const se = incomingEdges(graph, n.id, 'source')[0];
      const up = se ? getNode(graph, se.fromNode) : null;
      return up?.type !== 'part_design';
    })
    .sort((a, b) => (a.y - b.y) || String(a.id).localeCompare(String(b.id)));

  // Trace each root into 1+ cleanly aligned horizontal sub-rows
  const laneStartY = 50;
  let curY = laneStartY;

  const collectDownstreamSubRows = (startNode) => {
    visited.add(startNode.id);
    if (startNode.type === 'part_design') {
      const downViews = outgoingEdges(graph, startNode.id, 'image')
        .map(e => getNode(graph, e.toNode))
        .filter(n => n?.type === 'part_views' && !visited.has(n.id));
      if (!downViews.length) return [[startNode]];
      const rows = [];
      downViews.forEach((pv, idx) => {
        const sub = collectDownstreamSubRows(pv);
        if (idx === 0) {
          sub[0].unshift(startNode);
        }
        rows.push(...sub);
      });
      return rows;
    }
    if (startNode.type === 'part_views') {
      const downMeshes = outgoingEdges(graph, startNode.id, 'views')
        .map(e => getNode(graph, e.toNode))
        .filter(n => (n?.type === 'blender_model' || n?.type === 'tripo_mesh') && !visited.has(n.id));
      if (!downMeshes.length) return [[startNode]];
      const rows = [];
      downMeshes.forEach((mn, idx) => {
        const sub = collectDownstreamSubRows(mn);
        if (idx === 0) {
          sub[0].unshift(startNode);
        }
        rows.push(...sub);
      });
      return rows;
    }
    if (startNode.type === 'blender_model' || startNode.type === 'tripo_mesh') {
      const downPosts = outgoingEdges(graph, startNode.id, 'mesh')
        .map(e => getNode(graph, e.toNode))
        .filter(n => (n?.type === 'model_scorer' || n?.type === 'tripo_retexture' || n?.type === 'model_preview') && !visited.has(n.id));
      if (!downPosts.length) return [[startNode]];
      const rows = [];
      downPosts.forEach((pn, idx) => {
        const sub = collectDownstreamSubRows(pn);
        if (idx === 0) sub[0].unshift(startNode);
        rows.push(...sub);
      });
      return rows;
    }
    if (startNode.type === 'model_scorer' || startNode.type === 'tripo_retexture') {
      const downPreviews = outgoingEdges(graph, startNode.id, 'mesh')
        .map(e => getNode(graph, e.toNode))
        .filter(n => n?.type === 'model_preview' && !visited.has(n.id));
      if (!downPreviews.length) return [[startNode]];
      const rows = [];
      downPreviews.forEach((pr, idx) => {
        visited.add(pr.id);
        if (idx === 0) rows.push([startNode, pr]);
        else rows.push([pr]);
      });
      return rows;
    }
    if (startNode.type === 'live2d_layers' || startNode.type === 'live2d_rig') {
      const layers = startNode.type === 'live2d_layers';
      const rows = [];
      for (const edge of outgoingEdges(graph, startNode.id, layers ? 'layers2d' : 'rig2d')) {
        const child = getNode(graph, edge.toNode);
        if (child?.type !== (layers ? 'live2d_rig' : 'live2d_export') || visited.has(child.id)) continue;
        rows.push(...collectDownstreamSubRows(child));
      }
      if (rows.length) {
        rows[0].unshift(startNode);
        return rows;
      }
    }
    return [[startNode]];
  };

  const placeLane = rootNode => {
    if (visited.has(rootNode.id)) return;
    const subRows = collectDownstreamSubRows(rootNode);
    for (const rowNodes of subRows) {
      let rowMaxH = 0;
      for (const rn of rowNodes) {
        const st = stageOf(rn);
        rn.x = colX[st] ?? partStartX;
        rn.y = Math.round(curY);
        rowMaxH = Math.max(rowMaxH, sizeOf(rn).height);
      }
      curY += rowMaxH + rowGap;
    }
  };
  for (const rootNode of [...designRoots, ...standaloneViewRoots]) placeLane(rootNode);

  // 5. Place balance_views cleanly below the part lanes
  const balanceNodes = nodes
    .filter(n => n.type === 'balance_views' && !visited.has(n.id))
    .sort((a, b) => (a.y - b.y));
  for (const bn of balanceNodes) {
    bn.x = colX.views ?? partStartX;
    bn.y = Math.round(curY);
    curY += sizeOf(bn).height + rowGap;
    visited.add(bn.id);
  }

  // Keep each Live2D stack in its own horizontal lane, including detached rigs.
  for (const type of ['live2d_layers', 'live2d_rig', 'live2d_export']) {
    nodes.filter(n => n.type === type).sort((a, b) => a.y - b.y).forEach(placeLane);
  }

  // 6. Place any remaining unvisited non-assembly / non-clay_assembly nodes cleanly so nothing is stranded or overlapping
  const orphans = nodes
    .filter(n => n.type !== 'assembly_export' && n.type !== 'clay_assembly' && !visited.has(n.id))
    .sort((a, b) => (a.y - b.y) || (a.x - b.x));
  for (const on of orphans) {
    const st = stageOf(on);
    on.x = colX[st] ?? partStartX;
    on.y = Math.round(curY);
    curY += sizeOf(on).height + rowGap;
    visited.add(on.id);
  }

  const partBandBottom = Math.max(curY - rowGap, laneStartY + 340);

  // 7. Vertically center upstream whole-views & auto_split (or stack if multiple)
  if (upstreamBalanceNodes.length === 1) {
    const bn = upstreamBalanceNodes[0];
    const sz = sizeOf(bn);
    bn.y = Math.max(50, Math.round(laneStartY + (partBandBottom - laneStartY - sz.height) / 2));
  } else if (upstreamBalanceNodes.length > 1) {
    let by = 50;
    for (const bn of upstreamBalanceNodes) {
      bn.y = Math.round(by);
      by += sizeOf(bn).height + rowGap;
    }
  }

  if (autoSplitNodes.length === 1) {
    const an = autoSplitNodes[0];
    const sz = sizeOf(an);
    an.y = Math.max(50, Math.round(laneStartY + (partBandBottom - laneStartY - sz.height) / 2));
  } else if (autoSplitNodes.length > 1) {
    let ay = 50;
    for (const an of autoSplitNodes) {
      an.y = Math.round(ay);
      ay += sizeOf(an).height + rowGap;
    }
  }

  // 7.5 Place clay_assembly checkpoint column between per-part lanes and assembly_export
  const clayAsmNodes = nodes.filter(n => n.type === 'clay_assembly');
  if (clayAsmNodes.length) {
    const preClayNodes = nodes.filter(n => n.type !== 'assembly_export' && n.type !== 'clay_assembly');
    const maxPreRightX = preClayNodes.length
      ? Math.max(...preClayNodes.map(n => n.x + sizeOf(n).width))
      : partStartX;
    const clayAsmX = Math.round(maxPreRightX + colGap);
    if (clayAsmNodes.length === 1) {
      const ca = clayAsmNodes[0];
      const sz = sizeOf(ca);
      ca.x = clayAsmX;
      ca.y = Math.max(50, Math.round(laneStartY + (partBandBottom - laneStartY - sz.height) / 2));
    } else {
      let cy = 50;
      for (const ca of clayAsmNodes) {
        ca.x = clayAsmX;
        ca.y = Math.round(cy);
        cy += sizeOf(ca).height + rowGap;
      }
    }
  }

  // 8. Place assembly_export to the right of the rightmost pipeline column
  const nonAsmNodes = nodes.filter(n => n.type !== 'assembly_export');
  const maxRightX = nonAsmNodes.length
    ? Math.max(...nonAsmNodes.map(n => n.x + sizeOf(n).width))
    : partStartX;
  const asmX = Math.round(maxRightX + colGap);
  const asmNodes = nodes.filter(n => n.type === 'assembly_export');
  if (asmNodes.length === 1) {
    const asm = asmNodes[0];
    const sz = sizeOf(asm);
    asm.x = asmX;
    asm.y = Math.max(50, Math.round(laneStartY + (partBandBottom - laneStartY - sz.height) / 2));
  } else {
    let ay = 50;
    for (const asm of asmNodes) {
      asm.x = asmX;
      asm.y = Math.round(ay);
      ay += sizeOf(asm).height + rowGap;
    }
  }

  resolveNodeOverlaps(graph, {measuredSizes, compact, minGapY: Math.min(rowGap, 36)});
  return graph;
}

export function createTemplateGraph(preset = 'unified_hybrid_pipeline') {
  const nodes = [];
  const edges = [];
  const connect = (fromNode, fromPort, toNode, toPort) => {
    edges.push({id: uid('edge'), fromNode, fromPort, toNode, toPort});
  };

  const finishTemplate = viewport => {
    const graph = {
      version: 1,
      preset,
      headBodyRatio: 'keep',
      customHeadBodyRatio: 6.8,
      proportionSpec: createProportionSpecFromArchetype('keep'),
      activeWorkspace: 'canvas', // 'canvas' | 'viewport' | 'viewport2d'
      viewport,
      nodes,
      edges,
    };
    if (preset === 'live2d_25d_vtuber' || preset === 'hybrid_3d_and_25d') {
      const branch = BUILTIN_BRANCH_PRESETS.find(b => b.id === 'live2d_pipeline');
      insertBranchPreset(graph, branch, {x: 410, y: 120});
    }
    return autoLayoutNodeGraph(graph);
  };

  if (preset === 'unified_hybrid_pipeline') {
    const src = createNode('source_image', 50, 50);
    const prop = createNode('proportion_guide', 50, 390);
    const cfg = createNode('agent_settings', 390, 50);
    const assembly = createNode('assembly_export', 780, 120, {
      materialMode: 'pbr',
      targetHeight: 1.65,
    });
    nodes.push(src, prop, cfg, assembly);
    return finishTemplate({panX: 30, panY: 24, zoom: 0.78});
  }

  const src = createNode('source_image', 50, 90);
  const maskNode = preset === 'mask_custom_split' ? createNode('mask_ref', 50, 350) : null;
  const style = createNode('style_ref', 50, maskNode ? 620 : 360);
  nodes.push(src);
  if (maskNode) nodes.push(maskNode);
  nodes.push(style);

  if (preset === 'live2d_25d_vtuber') return finishTemplate({panX: 24, panY: 20, zoom: 0.86});

  const assembly = createNode(
    'assembly_export',
    preset === 'blender_mcp_auto_pipeline' ? 2280 : preset === 'split_refine_pipeline' ? 1530 : 1170,
    260,
    {
      materialMode: (preset === 'standard_split' || preset === 'hybrid_3d_and_25d') ? 'mtoon' : 'pbr',
      targetHeight: preset === 'single_prop' ? 1.0 : 1.65,
    }
  );

  if (preset === 'blender_mcp_auto_pipeline') {
    const defaultBom = [
      {
        partId: 'part_hard_surface_a',
        partName: '硬表面主体部件 A',
        surfaceType: 'hard_surface',
        symmetryX: true,
        viewCount: 6,
        mountBase: '',
        splitHint: '结合整机六视图与原画局部细节，独立拆出该物理单元与真实底座，严禁把不共底的相邻部件强行并件',
      },
      {
        partId: 'part_module_b',
        partName: '附属结构部件 B',
        surfaceType: 'general',
        symmetryX: false,
        viewCount: 6,
        mountBase: '',
        splitHint: '依据整机正交视图的精确装配坐标独立拆出并补全被遮挡背面与装配接触面，供确认定稿后生成正交六视图',
      },
    ];
    const bal = createNode('balance_views', 360, 120, {
      partName: '整机正交六视图（前置蓝图）',
      promptHint: '先生成整机正/左/右/背/顶/底正交六视图，锁死全局空间布局、背面结构、顶部/安装位坐标与真实底座，再供下游自动拆件与白模总装对位',
      pose: 'natural',
      viewCount: 6,
      resolution: 1024,
      requireConfirm: true,
      enableViewsAudit: true,
      viewsThreshold: 85,
    });
    const autoSplit = createNode('auto_split', 760, 120, {
      title: 'AI 自动拆件规划 (BOM)',
      splitStrategy: 'auto',
      maxParts: 8,
      defaultViews: 6,
      targetScore: 88,
      enableSplitAudit: true,
      splitAuditThreshold: 85,
      enableViewsAudit: true,
      viewsAuditThreshold: 85,
      autoSpawnNodes: true,
      bomParts: defaultBom,
    });
    nodes.push(bal, autoSplit);
    connect(src.id, 'image', bal.id, 'source');
    connect(style.id, 'style', bal.id, 'style');
    connect(src.id, 'image', autoSplit.id, 'source');
    connect(bal.id, 'guide', autoSplit.id, 'guide');
    connect(style.id, 'style', autoSplit.id, 'style');

    const clayAsm = createNode('clay_assembly', 2660, 260, {
      title: '白模预拼接对位（保持分件）',
      shadingPreview: 'part_clay',
      checkClipping: true,
    });

    const rowGap = 390;
    defaultBom.forEach((bom, i) => {
      const y = 40 + i * rowGap;
      const pd = createNode('part_design', 1140, y, {
        partId: bom.partId,
        partName: bom.partName,
        surfaceType: bom.surfaceType,
        symmetryX: bom.symmetryX,
        requireConfirm: true,
        enableSplitAudit: true,
        splitThreshold: 85,
        mountBase: bom.mountBase || '',
        splitHint: bom.splitHint,
        resolution: 1024,
      });
      const pv = createNode('part_views', 1520, y, {
        partName: bom.partName,
        promptHint: '严格锁定已确认的拆分件母版结构与倒角细节，生成正/左/右/背/顶/底正交六视图',
        pose: 'natural',
        viewCount: bom.viewCount === 4 ? 4 : 6,
        enableViewsAudit: true,
        viewsThreshold: 85,
        resolution: 1024,
      });
      const bm = createNode('blender_model', 1910, y, {
        title: `BlenderMCP · ${bom.partName}`,
        partId: bom.partId,
        stage: 'clay',
        enableClayAssembly: true,
        modelingMode: bom.surfaceType === 'hard_surface' ? 'procedural_bmesh' : 'hybrid',
        symmetryX: bom.symmetryX,
      });
      const sc = createNode('model_scorer', 2300, y, {
        title: `打分闭环 · ${bom.partName}`,
        targetScore: 88,
        maxIterations: 5,
        autoAdvanceStage: true,
      });
      nodes.push(pd, pv, bm, sc);
      autoSplit.data.spawnedBranches.push({
        partId: bom.partId,
        designNodeId: pd.id,
        viewsNodeId: pv.id,
        modelNodeId: bm.id,
        scorerNodeId: sc.id,
      });
      connect(autoSplit.id, 'parts', pd.id, 'source');
      connect(style.id, 'style', pd.id, 'style');
      connect(pd.id, 'image', pv.id, 'source');
      connect(style.id, 'style', pv.id, 'style');
      connect(pv.id, 'views', bm.id, 'views');
      connect(style.id, 'style', bm.id, 'style');
      connect(bm.id, 'mesh', sc.id, 'mesh');
      connect(pv.id, 'views', sc.id, 'views');
      connect(sc.id, 'mesh', clayAsm.id, 'meshes');
    });

    nodes.push(clayAsm);
    connect(bal.id, 'guide', clayAsm.id, 'guide');
    connect(bal.id, 'guide', assembly.id, 'guide');
    connect(clayAsm.id, 'mesh', assembly.id, 'meshes');
    assembly.y = Math.round((40 + (defaultBom.length - 1) * rowGap) / 2);
    nodes.push(assembly);
    return finishTemplate({panX: 18, panY: 20, zoom: 0.56});
  }

  if (preset === 'split_refine_pipeline') {
    const stagedDefs = [
      {
        partName: '硬表面部件 A（武器/护甲）',
        surfaceType: 'hard_surface',
        splitHint: '从主立绘中独立拆出该硬表面部件，补全被手部或衣料遮挡的完整轮廓、倒角与分件接缝',
        promptHint: '严格锁定上游细化部件设计图的全部结构与表面细节，生成正/左/右/背/顶/底正交六视图',
        pose: 'natural',
        viewCount: 6,
        quality: 'smart',
        polyFaces: 20000,
        tex: 4096,
        removeLighting: false,
      },
      {
        partName: '主体/服饰部件 B',
        surfaceType: 'general',
        splitHint: '剥离外层已拆出的武器/装备遮挡，补全内层完整服饰结构与对称细节',
        promptHint: '严格锁定上游细化部件设计图，保持正交无透视四视图与清晰结构边界',
        pose: 't',
        viewCount: 4,
        quality: 'high',
        polyFaces: 2000000,
        tex: 4096,
        removeLighting: true,
      },
    ];
    const rowGap = 330;
    stagedDefs.forEach((def, i) => {
      const y = 60 + i * rowGap;
      const pd = createNode('part_design', 390, y, {
        partName: def.partName,
        surfaceType: def.surfaceType,
        splitHint: def.splitHint,
        resolution: 1024,
      });
      const pv = createNode('part_views', 770, y, {
        partName: def.partName,
        promptHint: def.promptHint,
        pose: def.pose,
        viewCount: def.viewCount === 6 ? 6 : 4,
        resolution: 1024,
      });
      const tm = createNode('tripo_mesh', 1150, y, {
        title: `Tripo · ${def.partName}`,
        quality: def.quality,
        polyFaces: def.polyFaces,
        textureSize: def.tex || 4096,
        removeLighting: Boolean(def.removeLighting),
      });
      nodes.push(pd, pv, tm);
      connect(src.id, 'image', pd.id, 'source');
      connect(style.id, 'style', pd.id, 'style');
      connect(pd.id, 'image', pv.id, 'source');
      connect(style.id, 'style', pv.id, 'style');
      connect(pv.id, 'views', tm.id, 'views');
      connect(tm.id, 'mesh', assembly.id, 'meshes');
    });
    const balY = 60 + stagedDefs.length * rowGap;
    const bal = createNode('balance_views', 770, balY, {pose: 't'});
    nodes.push(bal);
    connect(src.id, 'image', bal.id, 'source');
    connect(style.id, 'style', bal.id, 'style');
    connect(bal.id, 'guide', assembly.id, 'guide');
    assembly.y = Math.round((60 + (stagedDefs.length - 1) * rowGap) / 2);
    nodes.push(assembly);
    return finishTemplate({panX: 24, panY: 20, zoom: 0.65});
  }

  const partDefs = preset === 'single_prop'
    ? [
        {partName: '主体物件', promptHint: '保持正交无透视四视图，上下像素高度严格对齐', pose: 'natural', quality: 'high', polyFaces: 2000000, tex: 4096},
      ]
    : preset === 'mask_custom_split'
      ? [
          {partName: 'Mask拆出部件 A', promptHint: '严格仅拆出 Mask 高亮/指定颜色覆盖的独立部件，补全被遮挡背面', pose: 'natural', quality: 'high', polyFaces: 2000000, tex: 4096, removeLighting: true, wireMask: true, maskMode: 'auto'},
          {partName: '剩余主体部件 B', promptHint: '剥离已由部件 A 拆出的外层部件，补全内层完整结构', pose: 't', quality: 'high', polyFaces: 3000000, tex: 8192, removeLighting: true},
        ]
      : preset === 'deluxe_composite'
        ? [
            {partName: '无发裸脸', promptHint: '剥离全部头发与刘海遮挡，保留完整光头头骨、五官与双耳', pose: 'natural', quality: 'high', polyFaces: 1000000, tex: 4096, removeLighting: true},
            {partName: '独立头发与发饰', promptHint: '仅保留前后完整发型与发饰，内部头模挖空不画脸部皮肤', pose: 'natural', quality: 'high', polyFaces: 3000000, tex: 8192, removeLighting: true},
            {partName: '上衣与肩甲', promptHint: 'T姿势展开双臂，剥离头发与下裙遮挡', pose: 't', quality: 'high', polyFaces: 2000000, tex: 8192},
            {partName: '下裙与鞋履', promptHint: '完整下装与鞋靴结构', pose: 't', quality: 'high', polyFaces: 2000000, tex: 4096},
            {partName: '背部翅膀', promptHint: '独立拆出对称完整的翅膀结构，去除人物身体遮挡', pose: 'natural', quality: 'high', polyFaces: 2000000, tex: 4096},
            {partName: '主武器', promptHint: '独立垂直或水平正交摆放，结构清晰对称', pose: 'natural', quality: 'smart', polyFaces: 15000, tex: 4096},
          ]
        : [
            {partName: '无发裸脸', promptHint: '剥离全部头发与刘海遮挡，保留完整光头头骨、精致二次元五官与双耳', pose: 'natural', quality: 'high', polyFaces: 1000000, tex: 4096, removeLighting: true},
            {partName: '独立头发与发饰', promptHint: '仅保留完整前后发与头饰，挖空脸部与颈部皮肤', pose: 'natural', quality: 'high', polyFaces: 3000000, tex: 4096, removeLighting: true},
            {partName: '服装身体', promptHint: '无头T姿势完整服装与躯干四肢（含颈部柱体以便衔接头部）', pose: 't', quality: 'high', polyFaces: 3000000, tex: 8192, removeLighting: true},
          ];

  const rowGap = 285;
  partDefs.forEach((def, i) => {
    const y = 60 + i * rowGap;
    const pv = createNode('part_views', 410, y, {
      partName: def.partName,
      promptHint: def.promptHint,
      pose: def.pose,
      resolution: def.polyFaces >= 3000000 ? 2048 : 1024,
      maskMode: def.maskMode || 'auto',
    });
    const tm = createNode('tripo_mesh', 790, y, {
      title: `Tripo · ${def.partName}`,
      quality: def.quality,
      polyFaces: def.polyFaces,
      textureSize: def.tex || 4096,
      removeLighting: Boolean(def.removeLighting),
    });
    nodes.push(pv, tm);
    connect(src.id, 'image', pv.id, 'source');
    if (maskNode && def.wireMask) {
      connect(maskNode.id, 'mask', pv.id, 'mask');
    }
    connect(style.id, 'style', pv.id, 'style');
    connect(pv.id, 'views', tm.id, 'views');
    connect(tm.id, 'mesh', assembly.id, 'meshes');
  });

  if (preset !== 'single_prop') {
    const balY = 60 + partDefs.length * rowGap;
    const bal = createNode('balance_views', 410, balY, {pose: 't'});
    nodes.push(bal);
    connect(src.id, 'image', bal.id, 'source');
    connect(style.id, 'style', bal.id, 'style');
    connect(bal.id, 'guide', assembly.id, 'guide');
    assembly.y = Math.round((60 + (partDefs.length - 1) * rowGap) / 2);
  }

  nodes.push(assembly);
  return finishTemplate({panX: 24, panY: 20, zoom: 0.72});
}

const VALID_TEMPLATE_PRESETS = new Set([
  'unified_hybrid_pipeline',
  'live2d_25d_vtuber',
  'hybrid_3d_and_25d',
  'standard_split',
  'deluxe_composite',
  'mask_custom_split',
  'single_prop',
  'split_refine_pipeline',
  'blender_mcp_auto_pipeline',
]);

export function ensureNodeGraph(p, explicitPreset = '') {
  if (!p.nodeGraph || p.nodeGraph.version !== 1 || !Array.isArray(p.nodeGraph.nodes)) {
    const mode = VALID_TEMPLATE_PRESETS.has(explicitPreset)
      ? explicitPreset
      : p?.workflow?.subjectMode === 'prop'
        ? 'single_prop'
        : p?.workflow?.subjectMode === 'composite'
          ? 'deluxe_composite'
          : 'unified_hybrid_pipeline';
    p.nodeGraph = createTemplateGraph(mode);
  }
  ensureGraphProportionSpec(p.nodeGraph);
  return p.nodeGraph;
}

export function isTripoNodeType(type) {
  return type === 'tripo_mesh' || type === 'tripo_retexture';
}

export function isDirectMeshProducerType(type) {
  return isTripoNodeType(type) || type === 'blender_model';
}

export function isMeshNodeType(type) {
  return isDirectMeshProducerType(type) || type === 'model_scorer' || type === 'model_preview' || type === 'clay_assembly';
}

export function isLive2DNodeType(type) {
  return type === 'live2d_layers' || type === 'live2d_rig' || type === 'live2d_export';
}

export function resolveUpstreamLive2DLayersNode(graph, nodeId, visited = new Set()) {
  if (!nodeId || visited.has(nodeId)) return null;
  visited.add(nodeId);
  const node = getNode(graph, nodeId);
  if (!node) return null;
  if (node.type === 'live2d_layers') return node;
  const lEdge = incomingEdges(graph, nodeId, 'layers2d')[0];
  if (lEdge) {
    const ln = getNode(graph, lEdge.fromNode);
    if (ln?.type === 'live2d_layers') return ln;
  }
  const rEdge = incomingEdges(graph, nodeId, 'rig2d')[0];
  if (rEdge) {
    return resolveUpstreamLive2DLayersNode(graph, rEdge.fromNode, visited);
  }
  return null;
}

export function resolveUpstreamMeshNode(graph, nodeId, visited = new Set()) {
  if (!nodeId || visited.has(nodeId)) return null;
  visited.add(nodeId);
  const node = getNode(graph, nodeId);
  if (!node) return null;
  // Published previews own local candidates, but are not pipeline mesh producers.
  if (visited.size === 1 && node.type === 'model_preview' && node.data?.agentAsset?.id) return node;
  if (isDirectMeshProducerType(node.type)) return node;
  if (node.type === 'model_scorer' || node.type === 'model_preview') {
    const mEdge = incomingEdges(graph, nodeId, 'mesh')[0];
    if (mEdge) return resolveUpstreamMeshNode(graph, mEdge.fromNode, visited);
  }
  if (node.type === 'clay_assembly') {
    for (const mEdge of incomingEdges(graph, nodeId, 'meshes')) {
      const found = resolveUpstreamMeshNode(graph, mEdge.fromNode, visited);
      if (found) return found;
    }
  }
  return null;
}

/**
 * Resolves ALL upstream direct 3D mesh producer entries ({meshNode, scorerNode}) behind a node,
 * transparently expanding multi-input `clay_assembly` nodes without merging individual parts.
 */
export function resolveUpstreamMeshEntries(graph, nodeId, visited = new Set()) {
  if (!nodeId || visited.has(nodeId)) return [];
  visited.add(nodeId);
  const node = getNode(graph, nodeId);
  if (!node) return [];
  if (isDirectMeshProducerType(node.type)) {
    return [{meshNode: node, scorerNode: resolveDownstreamScorerNode(graph, node.id)}];
  }
  if (node.type === 'model_scorer') {
    const mEdge = incomingEdges(graph, node.id, 'mesh')[0];
    const mn = mEdge ? resolveUpstreamMeshNode(graph, mEdge.fromNode, new Set(visited)) : null;
    return mn ? [{meshNode: mn, scorerNode: node}] : [];
  }
  if (node.type === 'model_preview') {
    const mEdge = incomingEdges(graph, node.id, 'mesh')[0];
    return mEdge ? resolveUpstreamMeshEntries(graph, mEdge.fromNode, visited) : [];
  }
  if (node.type === 'clay_assembly') {
    const out = [];
    const seenIds = new Set();
    for (const mEdge of incomingEdges(graph, node.id, 'meshes')) {
      for (const entry of resolveUpstreamMeshEntries(graph, mEdge.fromNode, new Set(visited))) {
        if (!seenIds.has(entry.meshNode.id)) {
          seenIds.add(entry.meshNode.id);
          out.push(entry);
        }
      }
    }
    return out;
  }
  return [];
}

export function resolveDownstreamScorerNode(graph, modelNodeId) {
  if (!modelNodeId) return null;
  for (const e of outgoingEdges(graph, modelNodeId, 'mesh')) {
    const dn = getNode(graph, e.toNode);
    if (dn?.type === 'model_scorer') return dn;
  }
  return null;
}

export function isUpstreamWholeViewsNode(graph, nodeId) {
  const node = getNode(graph, nodeId);
  if (!node || node.type !== 'balance_views') return false;
  return outgoingEdges(graph, nodeId, 'guide').some(e => {
    const dst = getNode(graph, e.toNode);
    return dst?.type === 'auto_split' || dst?.type === 'part_design';
  });
}

export function resolveUpstreamBalanceViewsNode(graph, nodeId, visited = new Set()) {
  if (!nodeId || visited.has(nodeId)) return null;
  visited.add(nodeId);
  const node = getNode(graph, nodeId);
  if (!node) return null;
  if (node.type === 'balance_views') return node;
  const guideEdge = incomingEdges(graph, nodeId, 'guide')[0];
  if (guideEdge) {
    const gn = getNode(graph, guideEdge.fromNode);
    if (gn?.type === 'balance_views') return gn;
  }
  if (node.type === 'part_design' || node.type === 'part_views') {
    const srcEdge = incomingEdges(graph, nodeId, 'source')[0];
    if (srcEdge) {
      const sn = getNode(graph, srcEdge.fromNode);
      if (sn?.type === 'auto_split' || sn?.type === 'part_design') {
        return resolveUpstreamBalanceViewsNode(graph, sn.id, visited);
      }
    }
  }
  return null;
}

export function resolveUpstreamSourceImageDoc(graph, nodeId, visited = new Set()) {
  if (!nodeId || visited.has(nodeId)) return null;
  visited.add(nodeId);
  const node = getNode(graph, nodeId);
  if (!node) return null;
  if (node.type === 'source_image' || node.type === 'part_design') {
    return node.data?.image || null;
  }
  if (node.type === 'auto_split') {
    const se = incomingEdges(graph, nodeId, 'source')[0];
    return se ? resolveUpstreamSourceImageDoc(graph, se.fromNode, visited) : null;
  }
  return null;
}

export function syncAutoSplitDownstreamBranches(graph, autoSplitNodeId) {
  const autoNode = getNode(graph, autoSplitNodeId);
  if (!autoNode || autoNode.type !== 'auto_split') throw Error(`自动拆件节点不存在: ${autoSplitNodeId}`);
  const bomParts = Array.isArray(autoNode.data?.bomParts) ? autoNode.data.bomParts : [];
  if (!bomParts.length) return {created: [], updated: [], branches: []};

  const styleNode = graph.nodes.find(n => n.type === 'style_ref') || null;
  const clayAsmNode = graph.nodes.find(n => n.type === 'clay_assembly') || null;
  const asmNode = graph.nodes.find(n => n.type === 'assembly_export') || null;
  const existingBranches = Array.isArray(autoNode.data.spawnedBranches) ? autoNode.data.spawnedBranches : [];
  const existingByPartId = new Map();
  for (const br of existingBranches) {
    if (br?.partId && getNode(graph, br.designNodeId)) {
      existingByPartId.set(br.partId, br);
    }
  }
  // Also discover manually wired downstream part_design nodes by partId or order
  const wiredDesigns = outgoingEdges(graph, autoNode.id, 'parts')
    .map(e => getNode(graph, e.toNode))
    .filter(n => n?.type === 'part_design');
  for (const wd of wiredDesigns) {
    if (wd.params?.partId && !existingByPartId.has(wd.params.partId)) {
      const pv = outgoingEdges(graph, wd.id, 'image').map(e => getNode(graph, e.toNode)).find(n => n?.type === 'part_views');
      const bm = pv ? outgoingEdges(graph, pv.id, 'views').map(e => getNode(graph, e.toNode)).find(n => n?.type === 'blender_model') : null;
      const sc = bm ? resolveDownstreamScorerNode(graph, bm.id) : null;
      existingByPartId.set(wd.params.partId, {
        partId: wd.params.partId,
        designNodeId: wd.id,
        viewsNodeId: pv?.id || '',
        modelNodeId: bm?.id || '',
        scorerNodeId: sc?.id || '',
      });
    }
  }

  const baseX = Math.round((autoNode.x || 406) + 392);
  const startY = 50;
  const rowGap = 760;
  const created = [];
  const updated = [];
  const nextBranches = [];
  const defTargetScore = Number.isFinite(Number(autoNode.params?.targetScore))
    ? Math.max(60, Math.min(98, Number(autoNode.params.targetScore)))
    : 88;

  bomParts.forEach((bom, idx) => {
    const partId = String(bom.partId || `part_${idx + 1}`).trim();
    const partName = String(bom.partName || `拆分部件 ${idx + 1}`).trim();
    const surfaceType = ['general', 'hard_surface', 'organic'].includes(bom.surfaceType) ? bom.surfaceType : 'general';
    const symmetryX = Boolean(bom.symmetryX);
    const viewCount = Number(bom.viewCount) === 4 ? 4 : (Number(autoNode.params?.defaultViews) === 4 ? 4 : 6);
    const splitHint = String(bom.splitHint || '').trim();
    const mountBase = String(bom.mountBase || '').trim();
    const sourceBbox = normalizeNormalizedBbox(bom.sourceBbox);
    const guideBboxes = normalizeGuideBboxes(bom.guideBboxes);
    const enableSplitAudit = autoNode.params?.enableSplitAudit !== false;
    const splitThreshold = Number.isFinite(Number(autoNode.params?.splitAuditThreshold))
      ? Math.max(60, Math.min(98, Number(autoNode.params.splitAuditThreshold)))
      : 85;
    const enableViewsAudit = autoNode.params?.enableViewsAudit !== false;
    const viewsThreshold = Number.isFinite(Number(autoNode.params?.viewsAuditThreshold))
      ? Math.max(60, Math.min(98, Number(autoNode.params.viewsAuditThreshold)))
      : 85;
    const y = startY + idx * rowGap;

    const existing = existingByPartId.get(partId);
    if (existing && getNode(graph, existing.designNodeId)) {
      const pd = getNode(graph, existing.designNodeId);
      pd.params.partId = partId;
      pd.params.partName = partName;
      pd.params.surfaceType = surfaceType;
      pd.params.symmetryX = symmetryX;
      pd.params.requireConfirm = true;
      pd.params.enableSplitAudit = enableSplitAudit;
      pd.params.splitThreshold = splitThreshold;
      if (mountBase) pd.params.mountBase = mountBase;
      if (sourceBbox) pd.params.sourceBbox = sourceBbox;
      if (guideBboxes) pd.params.guideBboxes = guideBboxes;
      if (splitHint) pd.params.splitHint = splitHint;
      const pv = existing.viewsNodeId ? getNode(graph, existing.viewsNodeId) : null;
      if (pv) {
        pv.params.partName = partName;
        pv.params.viewCount = viewCount;
        pv.params.enableViewsAudit = enableViewsAudit;
        pv.params.viewsThreshold = viewsThreshold;
      }
      const bm = existing.modelNodeId ? getNode(graph, existing.modelNodeId) : null;
      if (bm) {
        bm.params.partId = partId;
        bm.params.title = `BlenderMCP · ${partName}`;
        bm.params.symmetryX = symmetryX;
      }
      const sc = existing.scorerNodeId ? getNode(graph, existing.scorerNodeId) : null;
      if (sc) {
        sc.params.title = `打分闭环 · ${partName}`;
      }
      updated.push(pd.id);
      nextBranches.push(existing);
      return;
    }

    const pd = createNode('part_design', baseX, y, {
      partId,
      partName,
      surfaceType,
      symmetryX,
      requireConfirm: true,
      enableSplitAudit,
      splitThreshold,
      mountBase,
      sourceBbox,
      guideBboxes,
      splitHint: splitHint || `结合整机正交视图与主立绘局部细节独立拆出「${partName}」，锁定真实底座并补全遮挡背面`,
      resolution: 1024,
    });
    const pv = createNode('part_views', baseX + 380, y, {
      partName,
      promptHint: `严格锁定上游已确认的「${partName}」细化设计图，生成正交无透视${viewCount === 6 ? '六视图' : '四视图'}`,
      pose: 'natural',
      viewCount,
      enableViewsAudit,
      viewsThreshold,
      resolution: 1024,
    });
    const bm = createNode('blender_model', baseX + 770, y, {
      title: `BlenderMCP · ${partName}`,
      partId,
      stage: 'clay',
      modelingMode: surfaceType === 'hard_surface' ? 'procedural_bmesh' : 'hybrid',
      symmetryX,
    });
    const sc = createNode('model_scorer', baseX + 1160, y, {
      title: `打分闭环 · ${partName}`,
      targetScore: defTargetScore,
      maxIterations: 5,
      autoAdvanceStage: true,
    });
    graph.nodes.push(pd, pv, bm, sc);
    created.push(pd, pv, bm, sc);

    connectPorts(graph, autoNode.id, 'parts', pd.id, 'source');
    if (styleNode) connectPorts(graph, styleNode.id, 'style', pd.id, 'style');
    connectPorts(graph, pd.id, 'image', pv.id, 'source');
    if (styleNode) connectPorts(graph, styleNode.id, 'style', pv.id, 'style');
    connectPorts(graph, pv.id, 'views', bm.id, 'views');
    if (styleNode) connectPorts(graph, styleNode.id, 'style', bm.id, 'style');
    connectPorts(graph, bm.id, 'mesh', sc.id, 'mesh');
    connectPorts(graph, pv.id, 'views', sc.id, 'views');
    if (clayAsmNode) {
      connectPorts(graph, sc.id, 'mesh', clayAsmNode.id, 'meshes');
      if (asmNode && !outgoingEdges(graph, clayAsmNode.id, 'mesh').some(e => e.toNode === asmNode.id)) {
        connectPorts(graph, clayAsmNode.id, 'mesh', asmNode.id, 'meshes');
      }
    } else if (asmNode) {
      connectPorts(graph, sc.id, 'mesh', asmNode.id, 'meshes');
      asmNode.x = Math.max(asmNode.x, baseX + 1560);
    }

    nextBranches.push({
      partId,
      designNodeId: pd.id,
      viewsNodeId: pv.id,
      modelNodeId: bm.id,
      scorerNodeId: sc.id,
    });
  });

  autoNode.data.spawnedBranches = nextBranches;
  if (created.length > 0) {
    autoLayoutNodeGraph(graph, {compact: Boolean(graph.compactPreviewMode)});
  } else {
    resolveNodeOverlaps(graph, {compact: Boolean(graph.compactPreviewMode)});
  }
  return {created, updated, branches: nextBranches};
}

export function resolveUpstreamViewsNode(graph, nodeId, visited = new Set()) {
  if (!nodeId || visited.has(nodeId)) return null;
  visited.add(nodeId);
  const node = getNode(graph, nodeId);
  if (!node) return null;
  if (node.type === 'part_views') return node;
  if (visited.size === 1 && node.type === 'model_preview' && node.data?.agentAsset?.id && node.data.views?.front) return node;
  const vEdge = incomingEdges(graph, nodeId, 'views')[0];
  if (vEdge) {
    const vn = getNode(graph, vEdge.fromNode);
    if (vn?.type === 'part_views') return vn;
  }
  const mEdge = incomingEdges(graph, nodeId, 'mesh')[0];
  if (mEdge) {
    return resolveUpstreamViewsNode(graph, mEdge.fromNode, visited);
  }
  return null;
}

export function getNode(graph, id) {
  return graph?.nodes?.find(n => n.id === id) || null;
}

export function incomingEdges(graph, nodeId, portId = null) {
  return (graph?.edges || []).filter(e => e.toNode === nodeId && (portId === null || e.toPort === portId));
}

export function outgoingEdges(graph, nodeId, portId = null) {
  return (graph?.edges || []).filter(e => e.fromNode === nodeId && (portId === null || e.fromPort === portId));
}

function wouldCreateCycle(graph, fromNodeId, toNodeId) {
  if (fromNodeId === toNodeId) return true;
  const visited = new Set();
  const stack = [toNodeId];
  while (stack.length) {
    const cur = stack.pop();
    if (cur === fromNodeId) return true;
    if (visited.has(cur)) continue;
    visited.add(cur);
    for (const e of outgoingEdges(graph, cur)) {
      stack.push(e.toNode);
    }
  }
  return false;
}

export function canConnectPorts(graph, fromNodeId, fromPortId, toNodeId, toPortId) {
  const fn = getNode(graph, fromNodeId);
  const tn = getNode(graph, toNodeId);
  if (!fn || !tn) return {ok: false, reason: '节点不存在'};
  const fSpec = NODE_SPECS[fn.type]?.outputs?.find(o => o.id === fromPortId);
  const tSpec = NODE_SPECS[tn.type]?.inputs?.find(i => i.id === toPortId);
  if (!fSpec || !tSpec) return {ok: false, reason: '端口不存在'};
  if (fSpec.kind !== tSpec.kind) return {ok: false, reason: `端口类型不匹配（需要 ${tSpec.label}）`};
  if (wouldCreateCycle(graph, fromNodeId, toNodeId)) return {ok: false, reason: '不能形成循环连线'};
  return {ok: true, multi: Boolean(tSpec.multi)};
}

export function connectPorts(graph, fromNodeId, fromPortId, toNodeId, toPortId) {
  const check = canConnectPorts(graph, fromNodeId, fromPortId, toNodeId, toPortId);
  if (!check.ok) throw Error(check.reason);
  if (graph.edges.some(e => e.fromNode === fromNodeId && e.fromPort === fromPortId && e.toNode === toNodeId && e.toPort === toPortId)) {
    return graph;
  }
  if (!check.multi) {
    graph.edges = graph.edges.filter(e => !(e.toNode === toNodeId && e.toPort === toPortId));
  }
  graph.edges.push({id: uid('edge'), fromNode: fromNodeId, fromPort: fromPortId, toNode: toNodeId, toPort: toPortId});
  return graph;
}

export function disconnectEdge(graph, edgeId) {
  graph.edges = (graph.edges || []).filter(e => e.id !== edgeId);
}

export function removeNode(graph, p, nodeId) {
  const n = getNode(graph, nodeId);
  if (!n) return;
  const isOutputTerminal = x => x.type === 'assembly_export' || x.type === 'live2d_export';
  if (isOutputTerminal(n) && graph.nodes.filter(isOutputTerminal).length <= 1) {
    throw Error(
      n.type === 'live2d_export'
        ? '至少保留一个导出终点节点（3D 合体导出或 2.5D 皮套导出）'
        : '至少保留一个「3D 合体对位与导出」终点节点'
    );
  }
  graph.nodes = graph.nodes.filter(x => x.id !== nodeId);
  graph.edges = graph.edges.filter(e => e.fromNode !== nodeId && e.toNode !== nodeId);
  if (p?.placements) delete p.placements[nodeId];
}

export function addPartPipelineBranch(graph, {partName = '新拆分部件', promptHint = '', pose = 'natural', resolution = 1024, quality = 'high', aiModel = '', smartTopology = 'quad', polyFaces = 2000000, textureSize = 4096, pbr = true, removeLighting = false, candidateCount = 1, x = null, y = null} = {}) {
  const partNodes = graph.nodes.filter(n => n.type === 'part_design' || n.type === 'part_views' || n.type === 'balance_views' || isLive2DNodeType(n.type));
  const maxBottom = partNodes.reduce((m, n) => Math.max(m, n.y + estimateNodeSize(n, {compact: Boolean(graph.compactPreviewMode)}).height), 10);
  const baseX = Number.isFinite(x) ? Math.round(x) : 410;
  const nextY = Number.isFinite(y) ? Math.round(y) : Math.max(50, maxBottom + 44);

  const pv = createNode('part_views', baseX, nextY, {partName, promptHint, pose, resolution});
  const tm = createNode('tripo_mesh', baseX + 392, nextY, {
    title: `Tripo · ${partName}`,
    quality,
    aiModel: aiModel || (quality === 'smart' ? 'P2.0' : 'H3.5'),
    smartTopology,
    polyFaces,
    textureSize,
    pbr,
    removeLighting,
    candidateCount,
  });
  graph.nodes.push(pv, tm);

  const src = graph.nodes.find(n => n.type === 'source_image');
  const style = graph.nodes.find(n => n.type === 'style_ref');
  const ratio = graph.nodes.find(n => n.type === 'ratio_ref');
  const asm = graph.nodes.find(n => n.type === 'assembly_export');

  if (src) connectPorts(graph, src.id, 'image', pv.id, 'source');
  if (style) connectPorts(graph, style.id, 'style', pv.id, 'style');
  if (ratio && pose !== 'natural') connectPorts(graph, ratio.id, 'ratio', pv.id, 'ratio');
  connectPorts(graph, pv.id, 'views', tm.id, 'views');
  if (asm) connectPorts(graph, tm.id, 'mesh', asm.id, 'meshes');
  if (!Number.isFinite(x) && !Number.isFinite(y)) {
    resolveNodeOverlaps(graph, {compact: Boolean(graph.compactPreviewMode)});
  }
  return {partViewsNode: pv, tripoMeshNode: tm};
}

export const BUILTIN_BRANCH_PRESETS = Object.freeze([
  {
    id: 'builtin_face_hd',
    builtin: true,
    name: '无发裸脸（HD 100万面 · 去高光）',
    description: '剥离刘海与头发遮挡的完整裸头五官四视图 + H3.5 高精度建模',
    nodes: [
      {relId: 'n0', type: 'part_views', dx: 0, dy: 0, params: {partName: '无发裸脸', promptHint: '剥离全部头发与刘海遮挡，保留完整光头头骨、精致二次元五官与双耳', pose: 'natural', resolution: 1024}},
      {relId: 'n1', type: 'tripo_mesh', dx: 380, dy: 0, params: {title: 'Tripo · 无发裸脸', quality: 'high', aiModel: 'H3.5', smartTopology: 'quad', polyFaces: 1000000, textureSize: 4096, pbr: true, removeLighting: true, candidateCount: 1}},
    ],
    edges: [{from: 'n0', fromPort: 'views', to: 'n1', toPort: 'views'}],
    autoWire: {connectSource: true, connectStyle: true, connectRatio: false, connectAssembly: true},
  },
  {
    id: 'builtin_hair_hd8k',
    builtin: true,
    name: '高精独立头发（HD 300万面 · 8K去高光）',
    description: '2K 四视图挖空脸部皮肤，保留复杂发丝与发饰 + 300万面 8K 贴图',
    nodes: [
      {relId: 'n0', type: 'part_views', dx: 0, dy: 0, params: {partName: '独立头发与发饰', promptHint: '仅保留完整前后发与发饰，内部头模挖空不画脸部与颈部皮肤', pose: 'natural', resolution: 2048}},
      {relId: 'n1', type: 'tripo_mesh', dx: 380, dy: 0, params: {title: 'Tripo · 独立头发与发饰', quality: 'high', aiModel: 'H3.5', smartTopology: 'quad', polyFaces: 3000000, textureSize: 8192, pbr: true, removeLighting: true, candidateCount: 1}},
    ],
    edges: [{from: 'n0', fromPort: 'views', to: 'n1', toPort: 'views'}],
    autoWire: {connectSource: true, connectStyle: true, connectRatio: false, connectAssembly: true},
  },
  {
    id: 'builtin_outfit_body',
    builtin: true,
    name: 'T-Pose 服装身体（HD 300万面 · 8K）',
    description: '无头 T-Pose 服装躯干四肢（关联头身比参考）+ 300万面 8K 建模',
    nodes: [
      {relId: 'n0', type: 'part_views', dx: 0, dy: 0, params: {partName: '服装身体', promptHint: '无头T姿势完整服装与躯干四肢，保留颈部衔接柱体', pose: 't', resolution: 2048}},
      {relId: 'n1', type: 'tripo_mesh', dx: 380, dy: 0, params: {title: 'Tripo · 服装身体', quality: 'high', aiModel: 'H3.5', smartTopology: 'quad', polyFaces: 3000000, textureSize: 8192, pbr: true, removeLighting: true, candidateCount: 1}},
    ],
    edges: [{from: 'n0', fromPort: 'views', to: 'n1', toPort: 'views'}],
    autoWire: {connectSource: true, connectStyle: true, connectRatio: true, connectAssembly: true},
  },
  {
    id: 'builtin_smart_weapon',
    builtin: true,
    name: '硬表面武器/道具（Smart 四边面 1.5万面 + 重展UV上色）',
    description: '独立对称正交道具视图 + P2.0 智能四边面低模拓扑 + 自动重展开 Smart UV 与 4K 上色',
    nodes: [
      {relId: 'n0', type: 'part_views', dx: 0, dy: 0, params: {partName: '主武器', promptHint: '独立垂直正交摆放，去除人物手部遮挡，上下像素高度严格对齐', pose: 'natural', resolution: 1024}},
      {relId: 'n1', type: 'tripo_mesh', dx: 380, dy: 0, params: {title: 'Tripo · 主武器', quality: 'smart', aiModel: 'P2.0', smartTopology: 'quad', smartUv: true, autoRetexture: true, polyFaces: 15000, textureSize: 4096, pbr: true, removeLighting: false, candidateCount: 1}},
    ],
    edges: [{from: 'n0', fromPort: 'views', to: 'n1', toPort: 'views'}],
    autoWire: {connectSource: true, connectStyle: true, connectRatio: false, connectAssembly: true},
  },
  {
    id: 'builtin_smart_uv_retex_pipeline',
    builtin: true,
    name: '智能低模 → 独立重展开 UV 与上色（显式三阶分支）',
    description: '先生成 P2.0 纯四边面白模，再经独立「UV 重展开与上色」节点烘焙 4K 贴图（支持多皮肤换色）',
    nodes: [
      {relId: 'n0', type: 'part_views', dx: 0, dy: 0, params: {partName: '低模服装部件', promptHint: '正交无透视四视图，上下高度像素严格对齐', pose: 't', resolution: 1024}},
      {relId: 'n1', type: 'tripo_mesh', dx: 360, dy: 0, params: {title: 'Smart 四边面白模', quality: 'smart', aiModel: 'P2.0', smartTopology: 'quad', smartUv: false, autoRetexture: false, polyFaces: 20000, textureSize: 4096, pbr: true, removeLighting: true, candidateCount: 1}},
      {relId: 'n2', type: 'tripo_retexture', dx: 720, dy: 0, params: {title: 'UV 重展开与上色', smartUv: true, retexture: true, textureSize: 4096, pbr: true, removeLighting: true}},
    ],
    edges: [
      {from: 'n0', fromPort: 'views', to: 'n1', toPort: 'views'},
      {from: 'n1', fromPort: 'mesh', to: 'n2', toPort: 'mesh'},
      {from: 'n0', fromPort: 'views', to: 'n2', toPort: 'views'},
    ],
    autoWire: {connectSource: true, connectStyle: true, connectRatio: true, connectAssembly: true},
  },
  {
    id: 'builtin_split_refine_hard_surface',
    builtin: true,
    name: '先拆件细化 → 六视图 → 硬表面建模（两阶段工作流）',
    description: '先单独拆出硬表面部件并迭代细化倒角/分缝/机械结构，满意后再生成含顶/底视图的正交六视图（兼容未来 BlenderMCP 建模）',
    nodes: [
      {relId: 'n0', type: 'part_design', dx: 0, dy: 0, params: {partName: '硬表面部件', surfaceType: 'hard_surface', splitHint: '从主设计图中单独拆出该硬表面部件，补全被遮挡区域，明确倒角、分件接缝与对称机械结构', refinePrompt: '', refineMode: 'enhance_detail', resolution: 1024}},
      {relId: 'n1', type: 'part_views', dx: 380, dy: 0, params: {partName: '硬表面部件', promptHint: '严格锁定上游细化部件设计图的全部倒角、分缝与表面细节，生成正/左/右/背/顶/底正交六视图', pose: 'natural', viewCount: 6, resolution: 1024}},
      {relId: 'n2', type: 'tripo_mesh', dx: 760, dy: 0, params: {title: 'Tripo · 硬表面部件', quality: 'smart', aiModel: 'P2.0', smartTopology: 'quad', smartUv: true, autoRetexture: true, polyFaces: 20000, textureSize: 4096, pbr: true, removeLighting: false, candidateCount: 1}},
    ],
    edges: [
      {from: 'n0', fromPort: 'image', to: 'n1', toPort: 'source'},
      {from: 'n1', fromPort: 'views', to: 'n2', toPort: 'views'},
    ],
    autoWire: {connectSource: true, connectStyle: true, connectRatio: false, connectAssembly: true},
  },
  {
    id: 'builtin_blender_mcp_scored_branch',
    builtin: true,
    name: 'BlenderMCP 拆件确认 → 六视图 → 三阶建模 → 阈值打分闭环（推荐）',
    description: '独立拆分件细化并手动确认定稿 → 正交六视图 → BlenderMCP 白模/上色/材质三阶建模 + 目标分数阈值自动迭代打分',
    nodes: [
      {relId: 'n0', type: 'part_design', dx: 0, dy: 0, params: {partName: '硬表面独立部件', surfaceType: 'hard_surface', requireConfirm: true, splitHint: '从主立绘中独立拆出该部件并补全被遮挡背面与倒角接缝', refinePrompt: '', refineMode: 'enhance_detail', resolution: 1024}},
      {relId: 'n1', type: 'part_views', dx: 380, dy: 0, params: {partName: '硬表面独立部件', promptHint: '严格锁定已确认的细化母版，生成正/左/右/背/顶/底正交六视图', pose: 'natural', viewCount: 6, resolution: 1024}},
      {relId: 'n2', type: 'blender_model', dx: 770, dy: 0, params: {title: 'BlenderMCP · 硬表面独立部件', stage: 'clay', modelingMode: 'procedural_bmesh', subdivLevels: 2, bevelWidth: 0.004, dualScaleAo: true, residualProjection: true}},
      {relId: 'n3', type: 'model_scorer', dx: 1160, dy: 0, params: {title: '打分闭环 · 硬表面独立部件', targetScore: 88, maxIterations: 5, autoAdvanceStage: true}},
    ],
    edges: [
      {from: 'n0', fromPort: 'image', to: 'n1', toPort: 'source'},
      {from: 'n1', fromPort: 'views', to: 'n2', toPort: 'views'},
      {from: 'n2', fromPort: 'mesh', to: 'n3', toPort: 'mesh'},
      {from: 'n1', fromPort: 'views', to: 'n3', toPort: 'views'},
    ],
    autoWire: {connectSource: true, connectStyle: true, connectRatio: false, connectAssembly: true},
  },
  {
    id: 'live2d_pipeline',
    builtin: true,
    name: '2.5D Live2D 皮套与 Cubism PSD 完整分支（拆层 → 绑骨 → 导出）',
    description: '一键追加像素锁定分层 + 2.5D 绑骨与光流转头 + Cubism PSD 与皮套导出节点，自动接入主立绘与画风参考',
    nodes: [
      {
        relId: 'n0',
        type: 'live2d_layers',
        dx: 0,
        dy: 0,
        params: {
          partName: '2.5D 角色分层',
          characterId: 'my-character',
          morphology: 'humanoid',
          canvasWidth: 1024,
          canvasHeight: 1024,
          expressions: ['happy', 'surprised', 'angry', 'shy'],
          enableMultiView: true,
          enableLighting: false,
          promptHint: '',
        },
      },
      {
        relId: 'n1',
        type: 'live2d_rig',
        dx: 380,
        dy: 0,
        params: {
          title: '2.5D 绑骨与光流转头',
          enablePhysics: true,
          enableLipSync: true,
          enableAutoBlink: true,
          presetNotes: '',
        },
      },
      {
        relId: 'n2',
        type: 'live2d_export',
        dx: 760,
        dy: 0,
        params: {
          title: 'Cubism PSD 与皮套导出',
          exportPsd: true,
          exportRigBundle: true,
        },
      },
    ],
    edges: [
      {from: 'n0', fromPort: 'layers2d', to: 'n1', toPort: 'layers2d'},
      {from: 'n1', fromPort: 'rig2d', to: 'n2', toPort: 'rig2d'},
    ],
    autoWire: {connectSource: true, connectStyle: true, connectRatio: false, connectAssembly: false},
  },
]);

/**
 * Serializes the entire current graph structure & parameters (stripping project-specific image/mesh blobs)
 * into a reusable custom template definition.
 */
export function serializeGraphAsTemplate(graph, {id = '', name = '自定义模板', description = ''} = {}) {
  const idMap = new Map();
  const cleanNodes = (graph?.nodes || []).map((n, idx) => {
    const relId = `t_${idx}_${n.type}`;
    idMap.set(n.id, relId);
    return {
      relId,
      type: n.type,
      x: Math.round(n.x),
      y: Math.round(n.y),
      params: structuredClone(n.params || {}),
    };
  });
  const cleanEdges = (graph?.edges || [])
    .filter(e => idMap.has(e.fromNode) && idMap.has(e.toNode))
    .map(e => ({
      from: idMap.get(e.fromNode),
      fromPort: e.fromPort,
      to: idMap.get(e.toNode),
      toPort: e.toPort,
    }));
  return {
    id: id || `tpl_${crypto.randomUUID().slice(0, 8)}`,
    name: String(name || '自定义模板').trim().slice(0, 60),
    description: String(description || '').trim().slice(0, 160),
    createdAt: new Date().toISOString(),
    proportionSpec: graph?.proportionSpec ? normalizeProportionSpec(graph.proportionSpec) : undefined,
    viewport: structuredClone(graph?.viewport || {panX: 24, panY: 20, zoom: 0.86}),
    nodes: cleanNodes,
    edges: cleanEdges,
  };
}

/**
 * Instantiates a fresh nodeGraph from a custom saved template definition.
 */
export function instantiateGraphFromTemplate(tplDef) {
  if (!tplDef || !Array.isArray(tplDef.nodes) || !tplDef.nodes.length) {
    return createTemplateGraph('standard_split');
  }
  const nodes = [];
  const edges = [];
  const realIdMap = new Map();

  for (const item of tplDef.nodes) {
    if (!NODE_SPECS[item.type] || (item.type === 'agent_settings' && nodes.some(n=>n.type===item.type))) continue;
    const created = createNode(item.type, item.x ?? 80, item.y ?? 80, item.params || {});
    created.params = {...created.params, ...structuredClone(item.params || {})};
    // Project templates carry budgets, not consent to generate an extra mesh.
    if (item.type === 'agent_settings') Object.assign(created.params,{lowPoly:false,automatic:false});
    realIdMap.set(item.relId, created.id);
    nodes.push(created);
  }
  const propSpec = normalizeProportionSpec(tplDef.proportionSpec);
  const graph = {
    version: 1,
    preset: tplDef.id || 'custom',
    headBodyRatio: propSpec.enabled ? propSpec.archetype : 'keep',
    customHeadBodyRatio: propSpec.headRatio,
    proportionSpec: propSpec,
    activeWorkspace: 'canvas',
    viewport: structuredClone(tplDef.viewport || {panX: 24, panY: 20, zoom: 0.86}),
    nodes,
    edges,
  };
  for (const e of tplDef.edges || []) {
    const fn = realIdMap.get(e.from);
    const tn = realIdMap.get(e.to);
    if (fn && tn) {
      try { connectPorts(graph, fn, e.fromPort, tn, e.toPort); } catch { /* ignore invalid edge */ }
    }
  }
  if (!graph.nodes.some(n => n.type === 'assembly_export' || n.type === 'live2d_export')) {
    graph.nodes.push(createNode('assembly_export', 1170, 260));
  }
  return graph;
}

/**
 * Extracts selected nodes (optionally auto-pairing connected part_views <-> tripo_mesh) into a reusable Branch Preset.
 */
export function extractBranchPreset(graph, selectedIds = [], {id = '', name = '', description = '', autoPair = true} = {}) {
  const chosenSet = new Set(selectedIds.filter(nid => getNode(graph, nid)));
  if (!chosenSet.size) throw Error('请先在画布中点击或框选至少一个要保存的分支节点');

  // If user selected just a single part_design, part_views or tripo_mesh and autoPair is enabled, include its paired neighbors!
  if (autoPair && chosenSet.size === 1) {
    const onlyId = [...chosenSet][0];
    const onlyNode = getNode(graph, onlyId);
    if (onlyNode?.type === 'part_design') {
      for (const e of outgoingEdges(graph, onlyId, 'image')) {
        const dn = getNode(graph, e.toNode);
        if (dn?.type === 'part_views') {
          chosenSet.add(dn.id);
          for (const ve of outgoingEdges(graph, dn.id, 'views')) {
            const mn = getNode(graph, ve.toNode);
            if (mn?.type === 'tripo_mesh' || mn?.type === 'blender_model') {
              chosenSet.add(mn.id);
              const sc = resolveDownstreamScorerNode(graph, mn.id);
              if (sc) chosenSet.add(sc.id);
            }
          }
        }
      }
    } else if (onlyNode?.type === 'part_views') {
      for (const se of incomingEdges(graph, onlyId, 'source')) {
        const un = getNode(graph, se.fromNode);
        if (un?.type === 'part_design') chosenSet.add(un.id);
      }
      for (const e of outgoingEdges(graph, onlyId, 'views')) {
        const dn = getNode(graph, e.toNode);
        if (dn?.type === 'tripo_mesh' || dn?.type === 'blender_model') {
          chosenSet.add(dn.id);
          const sc = resolveDownstreamScorerNode(graph, dn.id);
          if (sc) chosenSet.add(sc.id);
        }
      }
    } else if (onlyNode?.type === 'tripo_mesh' || onlyNode?.type === 'blender_model' || onlyNode?.type === 'model_scorer' || onlyNode?.type === 'model_preview') {
      const bm = (onlyNode.type === 'model_scorer' || onlyNode.type === 'model_preview') ? resolveUpstreamMeshNode(graph, onlyId) : onlyNode;
      if (bm) {
        chosenSet.add(bm.id);
        const sc = resolveDownstreamScorerNode(graph, bm.id);
        if (sc) chosenSet.add(sc.id);
        for (const e of incomingEdges(graph, bm.id, 'views')) {
          const un = getNode(graph, e.fromNode);
          if (un?.type === 'part_views') {
            chosenSet.add(un.id);
            for (const se of incomingEdges(graph, un.id, 'source')) {
              const pd = getNode(graph, se.fromNode);
              if (pd?.type === 'part_design') chosenSet.add(pd.id);
            }
          }
        }
      }
    } else if (onlyNode?.type === 'live2d_layers') {
      for (const e of outgoingEdges(graph, onlyId, 'layers2d')) {
        const dn = getNode(graph, e.toNode);
        if (dn?.type === 'live2d_rig') chosenSet.add(dn.id);
      }
    } else if (onlyNode?.type === 'live2d_rig') {
      for (const e of incomingEdges(graph, onlyId, 'layers2d')) {
        const un = getNode(graph, e.fromNode);
        if (un?.type === 'live2d_layers') chosenSet.add(un.id);
      }
    }
  }

  // Never include global singleton assembly_export unless user explicitly selected multiple custom nodes? Keep non-assembly/non-source nodes clean
  if (chosenSet.size > 1) {
    for (const nid of [...chosenSet]) {
      const n = getNode(graph, nid);
      if (n?.type === 'assembly_export' || n?.type === 'source_image') chosenSet.delete(nid);
    }
  }

  const pickedNodes = graph.nodes.filter(n => chosenSet.has(n.id));
  if (!pickedNodes.length) throw Error('所选节点不包含可保存为分支的拆件或建模节点');

  const minX = Math.min(...pickedNodes.map(n => n.x));
  const minY = Math.min(...pickedNodes.map(n => n.y));
  const idMap = new Map();

  let connectSource = false;
  let connectStyle = false;
  let connectRatio = false;
  let connectAssembly = false;

  const branchNodes = pickedNodes.map((n, idx) => {
    const relId = `b_${idx}`;
    idMap.set(n.id, relId);
    for (const ie of incomingEdges(graph, n.id)) {
      if (!chosenSet.has(ie.fromNode)) {
        const up = getNode(graph, ie.fromNode);
        if (up?.type === 'source_image') connectSource = true;
        if (up?.type === 'style_ref') connectStyle = true;
        if (up?.type === 'ratio_ref') connectRatio = true;
      }
    }
    for (const oe of outgoingEdges(graph, n.id)) {
      if (!chosenSet.has(oe.toNode)) {
        const dn = getNode(graph, oe.toNode);
        if (dn?.type === 'assembly_export') connectAssembly = true;
      }
    }
    return {
      relId,
      type: n.type,
      dx: Math.round(n.x - minX),
      dy: Math.round(n.y - minY),
      params: structuredClone(n.params || {}),
    };
  });

  const branchEdges = graph.edges
    .filter(e => idMap.has(e.fromNode) && idMap.has(e.toNode))
    .map(e => ({
      from: idMap.get(e.fromNode),
      fromPort: e.fromPort,
      to: idMap.get(e.toNode),
      toPort: e.toPort,
    }));

  const firstPart = pickedNodes.find(n => n.type === 'part_design' || n.type === 'part_views' || n.type === 'live2d_layers');
  const fallbackName = firstPart?.params?.partName
    ? `${firstPart.params.partName} 分支`
    : `${NODE_SPECS[pickedNodes[0].type]?.defaultTitle || '自定义'} 分支`;

  return {
    id: id || `br_${crypto.randomUUID().slice(0, 8)}`,
    name: String(name || fallbackName).trim().slice(0, 60),
    description: String(description || '').trim().slice(0, 160),
    createdAt: new Date().toISOString(),
    nodes: branchNodes,
    edges: branchEdges,
    autoWire: {
      connectSource: connectSource || branchNodes.some(n => ['part_design', 'part_views', 'balance_views', 'live2d_layers'].includes(n.type)),
      connectStyle,
      connectRatio,
      connectAssembly: connectAssembly || branchNodes.some(n => isMeshNodeType(n.type) || n.type === 'balance_views'),
    },
  };
}

/**
 * Inserts a saved Branch Preset into `graph` at (anchorX, anchorY) or auto-stacked below existing branches,
 * automatically wiring upstream references & downstream assembly_export!
 */
export function insertBranchPreset(graph, branchDef, {x = null, y = null, autoWire = true} = {}) {
  if (!branchDef || !Array.isArray(branchDef.nodes) || !branchDef.nodes.length) {
    throw Error('无效的分支预设数据');
  }
  const existingMid = graph.nodes.filter(
    n => n.type === 'part_design' || n.type === 'part_views' || n.type === 'balance_views' || isMeshNodeType(n.type) || isLive2DNodeType(n.type)
  );
  const maxBottom = existingMid.reduce((m, n) => Math.max(m, n.y + estimateNodeSize(n, {compact: Boolean(graph.compactPreviewMode)}).height), 10);
  const baseX = Number.isFinite(x) ? Math.round(x) : 410;
  const baseY = Number.isFinite(y) ? Math.round(y) : Math.max(50, maxBottom + 44);

  const realIdMap = new Map();
  const createdNodes = [];

  for (const item of branchDef.nodes) {
    if (!NODE_SPECS[item.type] || (item.type === 'agent_settings' && graph.nodes.some(n=>n.type===item.type))) continue;
    const node = createNode(item.type, baseX + (item.dx || 0), baseY + (item.dy || 0), item.params || {});
    node.params = {...node.params, ...structuredClone(item.params || {})};
    if (item.type === 'agent_settings') Object.assign(node.params,{lowPoly:false,automatic:false});
    realIdMap.set(item.relId, node.id);
    graph.nodes.push(node);
    createdNodes.push(node);
  }

  for (const e of branchDef.edges || []) {
    const fn = realIdMap.get(e.from);
    const tn = realIdMap.get(e.to);
    if (fn && tn) {
      try { connectPorts(graph, fn, e.fromPort, tn, e.toPort); } catch { /* ignore */ }
    }
  }

  if (autoWire && branchDef.autoWire) {
    const autoSplit = graph.nodes.find(n => n.type === 'auto_split');
    const src = graph.nodes.find(n => n.type === 'source_image');
    const style = graph.nodes.find(n => n.type === 'style_ref');
    const ratio = graph.nodes.find(n => n.type === 'ratio_ref');
    const asm = graph.nodes.find(n => n.type === 'assembly_export');

    for (const node of createdNodes) {
      if (['part_design', 'part_views', 'balance_views', 'live2d_layers'].includes(node.type)) {
        if (branchDef.autoWire.connectSource && !incomingEdges(graph, node.id, 'source').length) {
          if (node.type === 'part_design' && autoSplit) {
            try { connectPorts(graph, autoSplit.id, 'parts', node.id, 'source'); } catch {}
          } else if (src) {
            try { connectPorts(graph, src.id, 'image', node.id, 'source'); } catch {}
          }
        }
        if (branchDef.autoWire.connectStyle && style && !incomingEdges(graph, node.id, 'style').length) {
          try { connectPorts(graph, style.id, 'style', node.id, 'style'); } catch {}
        }
        if ((node.type === 'part_views' || node.type === 'balance_views') && branchDef.autoWire.connectRatio && ratio && !incomingEdges(graph, node.id, 'ratio').length) {
          try { connectPorts(graph, ratio.id, 'ratio', node.id, 'ratio'); } catch {}
        }
      }
      if (node.type === 'blender_model' && branchDef.autoWire.connectStyle && style && !incomingEdges(graph, node.id, 'style').length) {
        try { connectPorts(graph, style.id, 'style', node.id, 'style'); } catch {}
      }
      if (branchDef.autoWire.connectAssembly && asm) {
        if (isMeshNodeType(node.type) && !outgoingEdges(graph, node.id, 'mesh').length) {
          try { connectPorts(graph, node.id, 'mesh', asm.id, 'meshes'); } catch {}
        } else if (node.type === 'balance_views' && !incomingEdges(graph, asm.id, 'guide').length) {
          try { connectPorts(graph, node.id, 'guide', asm.id, 'guide'); } catch {}
        }
      }
    }
  }

  if (!Number.isFinite(x) && !Number.isFinite(y)) {
    resolveNodeOverlaps(graph, {compact: Boolean(graph.compactPreviewMode)});
  }
  return createdNodes;
}

/**
 * Clones selected nodes in-place (Blender Shift+D style), keeping internal edges & upstream input links,
 * while resetting generated output caches so cloned branches start clean.
 */
export function cloneNodesInGraph(graph, nodeIds = [], offsetX = 40, offsetY = 60) {
  const validIds = nodeIds.filter(id => {
    const n = getNode(graph, id);
    return n && n.type !== 'assembly_export' && n.type !== 'agent_settings';
  });
  if (!validIds.length) return [];
  const chosen = new Set(validIds);
  const idMap = new Map();
  const cloned = [];

  for (const oldId of validIds) {
    const orig = getNode(graph, oldId);
    const copy = createNode(orig.type, orig.x + offsetX, orig.y + offsetY, orig.params || {});
    copy.params = {...copy.params, ...structuredClone(orig.params || {})};
    if (['part_design', 'part_views', 'live2d_layers'].includes(copy.type) && copy.params.partName) {
      copy.params.partName = `${copy.params.partName}_副本`;
    }
    if (orig.type === 'source_image' || orig.type === 'style_ref' || orig.type === 'ratio_ref') {
      copy.data = structuredClone(orig.data || {image: null});
    }
    idMap.set(oldId, copy.id);
    graph.nodes.push(copy);
    cloned.push(copy);
  }

  // Copy internal edges between cloned nodes AND upstream incoming edges from non-cloned inputs
  const currentEdges = [...graph.edges];
  for (const e of currentEdges) {
    if (chosen.has(e.fromNode) && chosen.has(e.toNode)) {
      try { connectPorts(graph, idMap.get(e.fromNode), e.fromPort, idMap.get(e.toNode), e.toPort); } catch {}
    } else if (!chosen.has(e.fromNode) && chosen.has(e.toNode)) {
      try { connectPorts(graph, e.fromNode, e.fromPort, idMap.get(e.toNode), e.toPort); } catch {}
    } else if (chosen.has(e.fromNode) && !chosen.has(e.toNode)) {
      const target = getNode(graph, e.toNode);
      if (target?.type === 'assembly_export' && e.toPort === 'meshes') {
        try { connectPorts(graph, idMap.get(e.fromNode), e.fromPort, e.toNode, 'meshes'); } catch {}
      }
    }
  }
  return cloned;
}

/**
 * Computes deterministic dependency stamp for incremental execution caching.
 */
export function nodeInputStamp(graph, nodeId, visited = new Set()) {
  if (visited.has(nodeId)) return 'cycle';
  visited.add(nodeId);
  const node = getNode(graph, nodeId);
  if (!node) return '';

  if (node.type === 'source_image' || node.type === 'mask_ref' || node.type === 'style_ref' || node.type === 'ratio_ref') {
    return JSON.stringify([node.type, node.data?.image?.sha256 || null, node.params?.note || '']);
  }
  if (node.type === 'auto_split') {
    const srcEdge = incomingEdges(graph, nodeId, 'source')[0];
    const guideEdge = incomingEdges(graph, nodeId, 'guide')[0];
    const balNode = guideEdge ? getNode(graph, guideEdge.fromNode) : null;
    const balViewHashes = balNode?.type === 'balance_views'
      ? getViewKeysForNode(balNode).map(k => balNode.data?.views?.[k]?.sha256 || null)
      : null;
    const maskEdge = incomingEdges(graph, nodeId, 'mask')[0];
    const styleEdge = incomingEdges(graph, nodeId, 'style')[0];
    return JSON.stringify([
      'auto_split',
      node.params?.splitStrategy || 'auto',
      node.params?.maxParts || 6,
      node.params?.defaultViews || 6,
      node.params?.splitPrompt || '',
      srcEdge ? nodeInputStamp(graph, srcEdge.fromNode, new Set(visited)) : null,
      guideEdge ? nodeInputStamp(graph, guideEdge.fromNode, new Set(visited)) : null,
      balViewHashes,
      maskEdge ? nodeInputStamp(graph, maskEdge.fromNode, new Set(visited)) : null,
      styleEdge ? nodeInputStamp(graph, styleEdge.fromNode, new Set(visited)) : null,
    ]);
  }
  if (node.type === 'part_design') {
    const srcEdge = incomingEdges(graph, nodeId, 'source')[0];
    const srcImgDoc = srcEdge ? resolveUpstreamSourceImageDoc(graph, srcEdge.fromNode) : null;
    const balNode = resolveUpstreamBalanceViewsNode(graph, nodeId);
    const balViewHashes = balNode
      ? getViewKeysForNode(balNode).map(k => balNode.data?.views?.[k]?.sha256 || null)
      : null;
    const maskEdge = incomingEdges(graph, nodeId, 'mask')[0];
    const styleEdge = incomingEdges(graph, nodeId, 'style')[0];
    return JSON.stringify([
      'part_design',
      node.params?.partName || '',
      node.params?.surfaceType || 'general',
      node.params?.mountBase || '',
      node.params?.sourceBbox || null,
      node.params?.guideBboxes || null,
      node.params?.splitHint || '',
      node.params?.refinePrompt || '',
      node.params?.refineMode || 'enhance_detail',
      node.params?.resolution || 1024,
      node.params?.maskMode || 'auto',
      node.params?.maskColor || '',
      node.params?.maskNote || '',
      node.data?.maskImage?.sha256 || null,
      srcImgDoc?.sha256 || null,
      balViewHashes,
      srcEdge ? nodeInputStamp(graph, srcEdge.fromNode, new Set(visited)) : null,
      maskEdge ? nodeInputStamp(graph, maskEdge.fromNode, new Set(visited)) : null,
      styleEdge ? nodeInputStamp(graph, styleEdge.fromNode, new Set(visited)) : null,
    ]);
  }
  if (node.type === 'part_views' || node.type === 'balance_views') {
    const srcEdge = incomingEdges(graph, nodeId, 'source')[0];
    const srcNode = srcEdge ? getNode(graph, srcEdge.fromNode) : null;
    const maskEdge = incomingEdges(graph, nodeId, 'mask')[0];
    const styleEdge = incomingEdges(graph, nodeId, 'style')[0];
    const effPropStamp = node.params?.headBodyRatio && node.params.headBodyRatio !== 'keep'
      ? [node.params.headBodyRatio, node.params.customHeadBodyRatio || 6.8]
      : proportionSpecStamp(ensureGraphProportionSpec(graph));
    const baseStamp = [
      node.type,
      node.params?.partName || '',
      node.params?.promptHint || '',
      node.params?.pose || 't',
      node.params?.resolution || 1024,
      effPropStamp,
      node.params?.maskMode || 'auto',
      node.params?.maskColor || '',
      node.data?.maskImage?.sha256 || null,
      node.params?.modCraftRules || null,
      graph.modMeta?.promptRules || null,
      srcEdge ? nodeInputStamp(graph, srcEdge.fromNode, new Set(visited)) : null,
      maskEdge ? nodeInputStamp(graph, maskEdge.fromNode, new Set(visited)) : null,
      styleEdge ? nodeInputStamp(graph, styleEdge.fromNode, new Set(visited)) : null,
    ];
    if (srcNode && srcNode.type !== 'source_image') {
      baseStamp.push(srcNode.data?.image?.sha256 || null);
    }
    const vc = getViewKeysForNode(node).length;
    if (node.type === 'part_views' && vc === 6) {
      baseStamp.push('views6');
    } else if (node.type === 'balance_views' && vc !== 3) {
      baseStamp.push(`views${vc}`);
    }
    return JSON.stringify(baseStamp);
  }
  if (node.type === 'blender_model') {
    const viewsEdge = incomingEdges(graph, nodeId, 'views')[0];
    const pv = viewsEdge ? getNode(graph, viewsEdge.fromNode) : null;
    const keys = pv ? getViewKeysForNode(pv) : GRAPH_VIEWS_4;
    const viewHashes = pv?.data?.views ? keys.map(v => pv.data.views[v]?.sha256 || null) : [];
    const styleEdge = incomingEdges(graph, nodeId, 'style')[0];
    return JSON.stringify([
      'blender_model',
      viewHashes,
      node.params?.stage || 'clay',
      node.params?.modelingMode || 'procedural_bmesh',
      Boolean(node.params?.symmetryX),
      node.params?.subdivLevels ?? 2,
      node.params?.bevelWidth ?? 0.004,
      node.params?.uvResolution || 1024,
      node.params?.dualScaleAo !== false,
      node.params?.residualProjection !== false,
      node.params?.modelingNote || '',
      styleEdge ? nodeInputStamp(graph, styleEdge.fromNode, new Set(visited)) : null,
    ]);
  }
  if (node.type === 'model_scorer') {
    const upMesh = resolveUpstreamMeshNode(graph, nodeId);
    const selMesh = upMesh?.data?.candidates?.find(c => c.id === upMesh?.data?.selectedId) || upMesh?.data?.candidates?.[0] || null;
    const pv = resolveUpstreamViewsNode(graph, nodeId);
    const keys = pv ? getViewKeysForNode(pv) : GRAPH_VIEWS_4;
    const viewHashes = pv?.data?.views ? keys.map(v => pv.data.views[v]?.sha256 || null) : [];
    const curStage = upMesh?.params?.stage || 'clay';
    return JSON.stringify([
      'model_scorer',
      selMesh?.sha256 || null,
      curStage,
      effectiveThresholdForStage(node, curStage),
      viewHashes,
      (selMesh?.resources || []).map(doc => doc.sha256 || doc.path),
    ]);
  }
  if (node.type === 'tripo_mesh') {
    const viewsEdge = incomingEdges(graph, nodeId, 'views')[0];
    const upstreamViewsNode = viewsEdge ? getNode(graph, viewsEdge.fromNode) : null;
    const viewHashes = upstreamViewsNode?.data?.views
      ? GRAPH_VIEWS_4.map(v => upstreamViewsNode.data.views[v]?.sha256 || null)
      : [null, null, null, null];
    const isSmart = node.params?.quality === 'smart';
    return JSON.stringify([
      'tripo_mesh',
      viewHashes,
      node.params?.quality || 'high',
      node.params?.aiModel || 'H3.5',
      node.params?.smartTopology || 'quad',
      isSmart ? (node.params?.smartUv !== false) : false,
      isSmart ? (node.params?.autoRetexture !== false) : true,
      node.params?.polyFaces || 0,
      node.params?.textureSize || 4096,
      Boolean(node.params?.pbr),
      Boolean(node.params?.removeLighting),
      node.params?.candidateCount || 1,
    ]);
  }
  if (node.type === 'tripo_retexture') {
    const mEdge = incomingEdges(graph, nodeId, 'mesh')[0];
    const upMesh = mEdge ? getNode(graph, mEdge.fromNode) : null;
    const selMesh = upMesh?.data?.candidates?.find(c => c.id === upMesh?.data?.selectedId) || upMesh?.data?.candidates?.[0] || null;
    const pvNode = resolveUpstreamViewsNode(graph, nodeId);
    const viewHashes = pvNode?.data?.views
      ? GRAPH_VIEWS_4.map(v => pvNode.data.views[v]?.sha256 || null)
      : [null, null, null, null];
    return JSON.stringify([
      'tripo_retexture',
      selMesh?.sha256 || null,
      node.params?.retexture !== false ? viewHashes : null,
      node.params?.smartUv !== false,
      node.params?.retexture !== false,
      node.params?.textureSize || 4096,
      node.params?.pbr !== false,
      Boolean(node.params?.removeLighting),
    ]);
  }

  if (node.type === 'model_preview') {
    const upMesh = resolveUpstreamMeshNode(graph, nodeId);
    const selMesh = upMesh?.data?.candidates?.find(c => c.id === upMesh?.data?.selectedId) || upMesh?.data?.candidates?.[0] || null;
    const pvNode = resolveUpstreamViewsNode(graph, nodeId);
    const keys = pvNode ? getViewKeysForNode(pvNode) : GRAPH_VIEWS_4;
    const viewHashes = pvNode?.data?.views ? keys.map(v => pvNode.data.views[v]?.sha256 || null) : [];
    return JSON.stringify([
      'model_preview',
      selMesh?.sha256 || null,
      viewHashes,
      node.params?.defaultShading || 'clay',
    ]);
  }

  if (node.type === 'clay_assembly') {
    const entries = resolveUpstreamMeshEntries(graph, nodeId);
    const partsSig = entries.map(({meshNode}) => {
      const sel = meshNode?.data?.candidates?.find(c => c.id === meshNode?.data?.selectedId) || meshNode?.data?.candidates?.[0] || null;
      return [meshNode.id, sel?.sha256 || null, Boolean(meshNode?.data?.completedStages?.clay)];
    });
    return JSON.stringify([
      'clay_assembly',
      node.params?.assemblyNote || '',
      Boolean(node.params?.checkClipping),
      partsSig,
    ]);
  }

  if (node.type === 'assembly_export') {
    const meshEdges = incomingEdges(graph, nodeId, 'meshes');
    const seen = new Set();
    const selectedMeshes = [];
    for (const e of meshEdges) {
      for (const {meshNode: mn} of resolveUpstreamMeshEntries(graph, e.fromNode)) {
        if (!mn || seen.has(mn.id)) continue;
        seen.add(mn.id);
        const sel = mn.data?.candidates?.find(c => c.id === mn.data?.selectedId) || mn.data?.candidates?.[0] || null;
        selectedMeshes.push([mn.id, sel?.id || null, sel?.sha256 || null]);
      }
    }
    return JSON.stringify(['assembly_export', node.params?.materialMode || 'pbr', selectedMeshes]);
  }
  if (node.type === 'live2d_layers') {
    const srcEdge = incomingEdges(graph, nodeId, 'source')[0];
    const styleEdge = incomingEdges(graph, nodeId, 'style')[0];
    return JSON.stringify([
      'live2d_layers',
      node.params?.partName || '',
      node.params?.characterId || 'my-character',
      node.params?.morphology || 'humanoid',
      node.params?.canvasWidth || 1024,
      node.params?.canvasHeight || 1024,
      Array.isArray(node.params?.expressions) ? node.params.expressions : [],
      Boolean(node.params?.enableMultiView),
      Boolean(node.params?.enableLighting),
      node.params?.promptHint || '',
      srcEdge ? nodeInputStamp(graph, srcEdge.fromNode, new Set(visited)) : null,
      styleEdge ? nodeInputStamp(graph, styleEdge.fromNode, new Set(visited)) : null,
    ]);
  }
  if (node.type === 'live2d_rig') {
    const layersEdge = incomingEdges(graph, nodeId, 'layers2d')[0];
    const upLayers = layersEdge ? getNode(graph, layersEdge.fromNode) : null;
    const layerHashes = Array.isArray(upLayers?.data?.layers)
      ? upLayers.data.layers.map(l => [l?.id || '', l?.doc?.sha256 || null])
      : [];
    const mvHashes = [...new Set(extractDocRefsDeep(upLayers?.data?.multiView).map(d => d.sha256 || d.path))].sort();
    const ltHashes = [...new Set(extractDocRefsDeep(upLayers?.data?.lighting).map(d => d.sha256 || d.path))].sort();
    return JSON.stringify([
      'live2d_rig',
      upLayers?.data?.masterImage?.sha256 || null,
      layerHashes,
      mvHashes,
      ltHashes,
      upLayers?.params?.characterId || '',
      upLayers?.params?.morphology || 'humanoid',
      Boolean(node.params?.enablePhysics),
      Boolean(node.params?.enableLipSync),
      Boolean(node.params?.enableAutoBlink),
      node.params?.presetNotes || '',
    ]);
  }
  if (node.type === 'live2d_export') {
    const rigEdge = incomingEdges(graph, nodeId, 'rig2d')[0];
    const upRig = rigEdge ? getNode(graph, rigEdge.fromNode) : null;
    return JSON.stringify([
      'live2d_export',
      upRig?.id || null,
      upRig?.data?.rigDoc?.sha256 || null,
      upRig?.data?.headMorphDoc?.sha256 || null,
      upRig?.data?.manifestDoc?.sha256 || null,
      Boolean(node.params?.exportPsd),
      Boolean(node.params?.exportRigBundle),
    ]);
  }
  return '';
}

export function nodeStatus(graph, nodeId) {
  const node = getNode(graph, nodeId);
  if (!node) return {state: 'empty', label: '未知'};
  if (node.type === 'proportion_guide') {
    const ps = ensureGraphProportionSpec(graph);
    return ps.enabled
      ? {state: 'ready', label: `${ps.headRatio} 头身已启用`}
      : {state: 'empty', label: '保持原画比例（非人形自动跳过）'};
  }
  if (node.type === 'agent_settings') {
    const mode = (node.params.deliveryMode ?? defaultDeliveryMode) === 'assembled_clay'
      ? tr('纯白模 · 本地装配', 'Assembled clay · local')
      : node.params.hardSurfaceColoring === 'blender' ? tr('本地上色', 'Local color') : tr('Tripo 上色', 'Tripo color');
    const base = node.params.lowPoly ? mode + tr(' · 高+低模', ' · high + low') : mode;
    return {state:'ready', label:node.params.topology === 'quad' ? tr('四边面 · ', 'Quad · ') + base : base};
  }

  if (node.type === 'source_image' || node.type === 'mask_ref' || node.type === 'style_ref' || node.type === 'ratio_ref') {
    return node.data?.image?.sha256
      ? {state: 'ready', label: node.type === 'mask_ref' ? '已载入 Mask' : '已载入图片'}
      : {state: 'empty', label: node.type === 'source_image' ? '请上传主立绘' : node.type === 'mask_ref' ? '请上传遮罩图' : '可选（未上传）'};
  }

  if (node.type === 'auto_split') {
    const srcEdge = incomingEdges(graph, nodeId, 'source')[0];
    const srcImg = srcEdge ? resolveUpstreamSourceImageDoc(graph, srcEdge.fromNode) : null;
    const guideEdge = incomingEdges(graph, nodeId, 'guide')[0];
    const guideBal = guideEdge ? getNode(graph, guideEdge.fromNode) : null;
    const bomCount = Array.isArray(node.data?.bomParts) ? node.data.bomParts.length : 0;
    if (!srcImg?.sha256) {
      return {state: 'waiting', label: bomCount > 0 ? `等待主立绘 · 已预置 ${bomCount} 件` : '等待主立绘输入'};
    }
    if (guideBal?.type === 'balance_views') {
      const balKeys = getViewKeysForNode(guideBal);
      const balHasAll = balKeys.every(k => guideBal.data?.views?.[k]?.sha256);
      if (!balHasAll) {
        return {state: 'waiting', label: '等待整机正交多视图生成'};
      }
      if (!guideBal.data?.confirmed && guideBal.params?.enableViewsAudit) {
        if (!viewsAuditPassed(guideBal)) {
          return {state: 'waiting', label: '等待整机多视图结构评分通过'};
        }
      }
      if (guideBal.params?.requireConfirm && !guideBal.data?.confirmed) {
        return {state: 'waiting', label: '等待整机正交多视图确认定稿'};
      }
    }
    const curStamp = nodeInputStamp(graph, nodeId);
    if (!node.data?.completedStamp || node.data.completedStamp !== curStamp || bomCount === 0) {
      return {state: 'dirty', label: '待 AI 自动拆件规划'};
    }
    return {state: 'ready', label: `BOM 已规划 (${bomCount} 部件)`};
  }

  if (node.type === 'part_design') {
    const hasImg = Boolean(node.data?.image?.sha256);
    const srcEdge = incomingEdges(graph, nodeId, 'source')[0];
    const srcNode = srcEdge ? getNode(graph, srcEdge.fromNode) : null;
    const srcImg = srcEdge ? resolveUpstreamSourceImageDoc(graph, srcEdge.fromNode) : null;
    if (!srcImg?.sha256) {
      return hasImg
        ? {state: 'ready', label: '拆分设计已就绪'}
        : {state: 'waiting', label: srcNode?.type === 'part_design' ? '等待上游拆分件完成' : srcNode?.type === 'auto_split' ? '等待主立绘与拆件规划' : '等待主立绘输入'};
    }
    const srcStatus = srcNode?.type === 'auto_split' ? nodeStatus(graph, srcNode.id) : null;
    if (!hasImg && srcNode?.type === 'auto_split' && srcStatus && srcStatus.state !== 'ready') {
      return {
        state: 'waiting',
        label: srcStatus.state === 'waiting' ? srcStatus.label : '等待整机视图与自动拆件规划完成',
      };
    }
    if (!hasImg) return {state: 'dirty', label: '待 AI 拆分件'};
    const curStamp = nodeInputStamp(graph, nodeId);
    if (node.data?.completedStamp && node.data.completedStamp !== curStamp) {
      return {state: 'dirty', label: (node.params?.refinePrompt || '').trim() ? '待 AI 细化迭代' : '参数/上游已改 · 待重拆'};
    }
    const revs = Array.isArray(node.data?.revisions) ? node.data.revisions : [];
    const activeRev = revs.find(r => r.id === node.data?.selectedRevisionId) || revs[revs.length - 1];
    const revLabel = revs.length > 1 && activeRev?.label
      ? `已细化 (${activeRev.label}/${revs.length})`
      : revs.length === 1 && activeRev?.label
        ? `拆分已就绪 (${activeRev.label})`
        : '拆分设计已就绪';
    if (node.data?.confirmed) {
      return {state: 'ready', confirmed: true, label: `${revLabel} · ✓ 已确认定稿`};
    }
    if (node.params?.enableSplitAudit) {
      const sa = node.data?.splitAudit;
      const thr = Number.isFinite(Number(node.params?.splitThreshold)) ? Math.max(60, Math.min(98, Number(node.params.splitThreshold))) : 85;
      const curSha = node.data?.image?.sha256 || '';
      if (!sa || !curSha || sa.imageSha256 !== curSha) {
        return {
          state: 'ready',
          needsSplitAudit: true,
          needsConfirm: Boolean(node.params?.requireConfirm),
          label: `${revLabel} · 待结构打分审计`,
        };
      }
      if (!splitAuditPassed(node)) {
        const scLbl = sa.score != null ? `${sa.score}%` : '--%';
        return {
          state: 'dirty',
          splitAuditFailed: true,
          bomOverGrouped: Boolean(sa.bomOverGrouped),
          label: sa.bomOverGrouped
            ? `拆件 ${scLbl} · BOM 过粗建议拆细`
            : `拆件审计 ${scLbl} < ${thr}% · 待返工`,
        };
      }
      const passLbl = `${revLabel} · 结构 ${sa.score ?? thr}% ✓`;
      if (node.params?.requireConfirm) {
        return {state: 'ready', needsConfirm: true, splitAuditPassed: true, label: `${passLbl} · 待确认定稿`};
      }
      return {state: 'ready', splitAuditPassed: true, confirmed: false, label: passLbl};
    }
    if (node.params?.requireConfirm) {
      return {state: 'ready', needsConfirm: true, label: `${revLabel} · 待确认定稿`};
    }
    return {state: 'ready', confirmed: Boolean(node.data?.confirmed), label: revLabel};
  }

  if (node.type === 'part_views' || node.type === 'balance_views') {
    const keys = getViewKeysForNode(node);
    const loadedCount = keys.filter(k => node.data?.views?.[k]?.sha256).length;
    const hasAll = loadedCount === keys.length;
    const isWhole = node.type === 'balance_views' && isUpstreamWholeViewsNode(graph, nodeId);
    const srcEdge = incomingEdges(graph, nodeId, 'source')[0];
    const srcNode = srcEdge ? getNode(graph, srcEdge.fromNode) : null;
    const srcImg = srcEdge ? resolveUpstreamSourceImageDoc(graph, srcEdge.fromNode) : null;
    const readyLabel = isWhole
      ? `整机${['三','四','五','六'][keys.length - 3]}视图已就绪`
      : (keys.length === 6 ? '六视图已就绪' : '视图已就绪');
    if (!srcImg?.sha256) {
      return hasAll
        ? {state: 'ready', label: readyLabel}
        : {state: 'waiting', label: srcNode?.type === 'part_design' ? '等待上游拆分件完成' : '等待主立绘输入'};
    }
    if (srcNode?.type === 'part_design') {
      if (srcNode.params?.requireConfirm && !srcNode.data?.confirmed) {
        return {state: 'waiting', label: '等待上游拆分件确认定稿'};
      }
      if (srcNode.params?.enableSplitAudit && !srcNode.data?.confirmed && !splitAuditPassed(srcNode)) {
        return {state: 'waiting', label: '等待上游拆分件结构审计通过'};
      }
    }
    if (!hasAll) {
      if (keys.length === 6 && loadedCount >= 4) {
        return {state: 'dirty', label: isWhole ? `待补齐整机六视图 (${loadedCount}/6)` : `待补齐六视图 (${loadedCount}/6)`};
      }
      return {state: 'dirty', label: isWhole ? (keys.length === 6 ? '待 AI 绘整机六视图' : '待 AI 绘整机视图') : (keys.length === 6 ? '待 AI 拆六视图' : '待 AI 拆图')};
    }
    const curStamp = nodeInputStamp(graph, nodeId);
    if (node.data?.completedStamp && node.data.completedStamp !== curStamp) {
      return {state: 'dirty', label: '上游已改 · 待重拆'};
    }
    const va = node.data?.viewsAudit;
    const vaFresh = viewsAuditFresh(node, graph);
    if (node.data?.confirmed) {
      return {
        state: 'ready',
        confirmed: true,
        viewsAuditPassed: viewsAuditPassed(node, graph),
        label: `${readyLabel} · ✓ 已确认定稿`,
      };
    }
    if (node.params?.enableViewsAudit) {
      const thr = Number.isFinite(Number(node.params?.viewsThreshold))
        ? Math.max(60, Math.min(98, Number(node.params.viewsThreshold)))
        : 85;
      if (!vaFresh) {
        return {
          state: 'ready',
          needsViewsAudit: true,
          needsConfirm: Boolean(node.params?.requireConfirm),
          label: `${readyLabel} · 待多视结构打分`,
        };
      }
      if (!viewsAuditPassed(node, graph)) {
        const scLbl = va.score != null ? `${va.score}%` : '--%';
        const repList = Array.isArray(va.repairViews) && va.repairViews.length ? ` (${va.repairViews.slice(0, 3).join(',')})` : '';
        return {
          state: 'dirty',
          viewsAuditFailed: true,
          hasFatalMisalignment: Boolean(va.hasFatalMisalignment),
          label: `多视对齐 ${scLbl} < ${thr}%${repList} · 待重修`,
        };
      }
      const passLbl = `${readyLabel} · 对齐 ${va.score ?? thr}% ✓`;
      if (node.params?.requireConfirm) {
        return {state: 'ready', needsConfirm: true, viewsAuditPassed: true, label: `${passLbl} · 待确认定稿`};
      }
      return {state: 'ready', viewsAuditPassed: true, label: passLbl};
    }
    if (node.type === 'balance_views' && node.params?.requireConfirm) {
      return {state: 'ready', needsConfirm: true, label: `${readyLabel} · 待确认定稿`};
    }
    return {state: 'ready', confirmed: Boolean(node.data?.confirmed), label: readyLabel};
  }

  if (node.type === 'blender_model') {
    if (node.data?.runtimeStatus) {
      return {state: 'running', label: node.data.runtimeStatus};
    }
    const pv = resolveUpstreamViewsNode(graph, nodeId);
    const viewsReady = pv && pv.type === 'part_views' && GRAPH_VIEWS_4.every(k => pv.data?.views?.[k]?.sha256);
    const pvAuditBlocked = Boolean(
      pv && pv.type === 'part_views' && pv.params?.enableViewsAudit && !pv.data?.confirmed &&
      !viewsAuditPassed(pv, graph)
    );
    const hasMesh = Array.isArray(node.data?.candidates) && node.data.candidates.length > 0;
    const stage = BLENDER_MODEL_STAGES.includes(node.params?.stage) ? node.params.stage : 'clay';
    const useClayAsm = shouldUseClayAssemblyStage(graph, node);
    const stageName = stage === 'clay'
      ? '白模阶段'
      : stage === 'clay_assembly'
        ? '白模拼接阶段'
        : stage === 'coloring'
          ? '分件上色阶段'
          : '分件材质阶段';
    const completed = node.data?.completedStages || {};
    if (!viewsReady && !hasMesh) return {state: 'waiting', label: '等待上游多视图就绪'};
    if (pvAuditBlocked && !hasMesh) return {state: 'waiting', label: '等待上游单件多视图结构评分通过'};
    const scorer = resolveDownstreamScorerNode(graph, nodeId);
    if (hasMesh && scorer?.data?.currentScore != null && !scorerPassed(scorer, graph)) {
      return {state: 'dirty', label: `${scorer.data.evaluatedStage || stage} ${scorer.data.currentScore}% · 待复核`};
    }
    if (hasMesh && (scorer ? scorerAllStagesPassed(scorer, graph) : completed.clay && (completed.clay_assembly || !useClayAsm) && completed.coloring && completed.material)) {
      return {state: 'ready', label: useClayAsm ? '四阶建模已全部达标 ✓' : '三阶建模已全部达标 ✓'};
    }
    if (stage === 'clay_assembly') {
      if (!hasMesh) return {state: 'waiting', label: '白模拼接 · 请先产出单件白模'};
      if (!completed.clay_assembly) {
        return {state: 'dirty', needsClayAssembly: true, label: '白模就绪 · 待白模拼接对位确认'};
      }
      return {state: 'ready', label: '白模拼接已确认 · 可进入分件上色'};
    }
    if (!hasMesh) return {state: 'dirty', label: `${stageName} · 待 BlenderMCP 建模`};
    if (!completed[stage]) {
      return {state: 'dirty', label: `${stageName} · 待打分达标`};
    }
    return {state: 'ready', label: `${stageName}已完成`};
  }

  if (node.type === 'model_scorer') {
    if (node.data?.runtimeStatus) {
      return {state: 'running', label: node.data.runtimeStatus};
    }
    const upMesh = resolveUpstreamMeshNode(graph, nodeId);
    const pv = resolveUpstreamViewsNode(graph, nodeId);
    const viewsReady = pv && GRAPH_VIEWS_4.every(k => pv.data?.views?.[k]?.sha256);
    const pvAuditBlocked = Boolean(
      pv && pv.type === 'part_views' && pv.params?.enableViewsAudit && !pv.data?.confirmed &&
      !viewsAuditPassed(pv, graph)
    );
    const upHasMesh = Array.isArray(upMesh?.data?.candidates) && upMesh.data.candidates.length > 0;
    const curStage = upMesh?.params?.stage || 'clay';
    const threshold = effectiveThresholdForStage(node, curStage);
    const stageName = curStage === 'clay'
      ? '白模'
      : curStage === 'clay_assembly'
        ? '白模拼接'
        : curStage === 'coloring'
          ? '分件上色'
          : '分件材质';
    if (!viewsReady && !upHasMesh) return {state: 'waiting', label: '等待上游建模与视图'};
    if (pvAuditBlocked && !upHasMesh) return {state: 'waiting', label: '等待上游单件多视图结构评分通过'};
    if (!upHasMesh) return {state: 'waiting', label: `等待${stageName}模型产出 (阈值≥${threshold}%)`};
    if (node.data?.currentScore != null && !scorerPassed(node, graph)) {
      const stage = node.data.evaluatedStage || curStage;
      const reason = node.data.auditRequired && !node.data.aiAudit ? '等待视觉审核' :
        node.data.aiAudit?.passedVerdict === false ? '视觉审核未通过' : `目标 ≥ ${effectiveThresholdForStage(node, stage)}% · 待复核`;
      return {state: 'dirty', label: `${stage} ${node.data.currentScore}% · ${reason}`};
    }
    if (curStage === 'clay_assembly') {
      const doneFit = Boolean(upMesh?.data?.completedStages?.clay_assembly);
      return doneFit
        ? {state: 'ready', label: '白模拼接已确认 · 保持分件进入上色'}
        : {state: 'waiting', label: '白模已达标 · 等待白模拼接对位确认'};
    }
    if (scorerAllStagesPassed(node, graph)) {
      const sc = node.data?.currentScore != null ? `${node.data.currentScore}%` : `≥${threshold}%`;
      const lbl = shouldUseClayAssemblyStage(graph, upMesh) ? '四阶已达标封板' : '三阶已达标封板';
      return {state: 'ready', label: `${lbl} (${sc}) ✓`};
    }
    if (node.data?.currentScore == null) {
      return {state: 'dirty', label: `待打分检视 (目标≥${threshold}%)`};
    }
    if (node.data.evaluatedStage !== curStage) {
      return {state: 'dirty', label: `已解锁${stageName}阶段 · 待评分 (≥${threshold}%)`};
    }
    return {state: 'ready', label: `${stageName} ${node.data.currentScore}% ≥ ${threshold}% ✓`};
  }

  if (node.type === 'tripo_mesh') {
    if (node.data?.runtimeStatus) {
      return {state: 'running', label: node.data.runtimeStatus};
    }
    const viewsEdge = incomingEdges(graph, nodeId, 'views')[0];
    const pv = viewsEdge ? getNode(graph, viewsEdge.fromNode) : null;
    const viewsReady = pv && pv.type === 'part_views' && GRAPH_VIEWS_4.every(k => pv.data?.views?.[k]?.sha256);
    const hasMesh = Array.isArray(node.data?.candidates) && node.data.candidates.length > 0;
    if (!viewsReady && !hasMesh) return {state: 'waiting', label: '等待上游四视图'};
    if (!hasMesh) return {state: 'dirty', label: '四视图就绪 · 待建模'};
    const curStamp = nodeInputStamp(graph, nodeId);
    if (node.data?.completedStamp && node.data.completedStamp !== curStamp) {
      return {state: 'dirty', label: '参数/视图已改 · 待重跑'};
    }
    return {state: 'ready', label: `已生成 (${node.data.candidates.length} 候选)`};
  }

  if (node.type === 'tripo_retexture') {
    if (node.data?.runtimeStatus) {
      return {state: 'running', label: node.data.runtimeStatus};
    }
    const mEdge = incomingEdges(graph, nodeId, 'mesh')[0];
    const upMesh = mEdge ? getNode(graph, mEdge.fromNode) : null;
    const upHasMesh = Array.isArray(upMesh?.data?.candidates) && upMesh.data.candidates.length > 0;
    const pv = resolveUpstreamViewsNode(graph, nodeId);
    const viewsReady = pv && GRAPH_VIEWS_4.every(k => pv.data?.views?.[k]?.sha256);
    const needViews = node.params?.retexture !== false;
    const hasOut = Array.isArray(node.data?.candidates) && node.data.candidates.length > 0;
    if (!upHasMesh && !hasOut) return {state: 'waiting', label: '等待上游 3D 白模/原模'};
    if (needViews && !viewsReady && !hasOut) return {state: 'waiting', label: '等待上色四视图'};
    if (!hasOut) return {state: 'dirty', label: '待重展 UV / 上色'};
    const curStamp = nodeInputStamp(graph, nodeId);
    if (node.data?.completedStamp && node.data.completedStamp !== curStamp) {
      return {state: 'dirty', label: '上游/参数已改 · 待重跑'};
    }
    return {state: 'ready', label: 'UV与贴图已完成'};
  }

  if (node.type === 'model_preview') {
    const upMesh = resolveUpstreamMeshNode(graph, nodeId);
    const cands = Array.isArray(upMesh?.data?.candidates) ? upMesh.data.candidates : [];
    const pv = resolveUpstreamViewsNode(graph, nodeId);
    const viewKeys = pv ? getViewKeysForNode(pv) : GRAPH_VIEWS_4;
    const viewCount = pv?.data?.views ? viewKeys.filter(k => pv.data.views[k]?.sha256).length : 0;
    if (cands.length > 0) {
      return {
        state: 'ready',
        label: viewCount > 0 ? `可展开预览 · 3D 白模 + ${viewCount} 视图` : '可展开预览 · 3D 白模就绪',
      };
    }
    if (viewCount > 0) {
      return {state: 'waiting', label: `已有 ${viewCount} 视图 · 等待上游 3D 模型`};
    }
    return {state: 'waiting', label: '等待接入 3D 模型或视图'};
  }

  if (node.type === 'clay_assembly') {
    if (node.data?.runtimeStatus) {
      return {state: 'running', label: node.data.runtimeStatus};
    }
    const parts = connectedClayAssemblyParts(graph, nodeId);
    if (!parts.length) return {state: 'waiting', label: '等待接入各部件白模节点'};
    const withMesh = parts.filter(p => p.hasClayMesh).length;
    if (withMesh === 0) {
      return {state: 'waiting', label: `等待上游 ${parts.length} 个部件产出白模`};
    }
    const blenderParts = parts.filter(p => p.meshNode?.type === 'blender_model');
    const allConfirmed = Boolean(node.data?.confirmed) && blenderParts.every(p => p.clayAssemblyDone);
    if (withMesh < parts.length && !allConfirmed) {
      return {state: 'waiting', label: `白模收集中 (${withMesh}/${parts.length}) · 可提前预拼`};
    }
    if (!allConfirmed) {
      return {state: 'dirty', needsConfirm: true, label: `白模已齐 (${withMesh}/${parts.length}) · 待拼接对位确认`};
    }
    return {state: 'ready', confirmed: true, label: `✓ 白模拼接已锁定 (${parts.length} 件分件上色)`};
  }

  if (node.type === 'assembly_export') {
    const readyMeshes = connectedAssemblyMeshes(graph, nodeId);
    if (!readyMeshes.length) return {state: 'waiting', label: '等待部件 3D 网格接入'};
    if (node.data?.exportRecord?.sourceStamp === nodeInputStamp(graph, nodeId)) {
      return {state: 'ready', label: '已导出最终资产'};
    }
    return {state: 'dirty', label: `已接入 ${readyMeshes.length} 个部件 · 可对位导出`};
  }

  if (node.type === 'live2d_layers') {
    const layers = Array.isArray(node.data?.layers) ? node.data.layers.filter(l => l?.doc?.sha256 || l?.doc?.path) : [];
    const srcEdge = incomingEdges(graph, nodeId, 'source')[0];
    const srcNode = srcEdge ? getNode(graph, srcEdge.fromNode) : null;
    if (!srcNode?.data?.image?.sha256) {
      return layers.length > 0
        ? {state: 'ready', label: `已拆 ${layers.length} 个图层`}
        : {state: 'waiting', label: '等待主立绘输入'};
    }
    if (!layers.length) return {state: 'dirty', label: '待 AI 2.5D 拆层'};
    const curStamp = nodeInputStamp(graph, nodeId);
    if (node.data?.completedStamp && node.data.completedStamp !== curStamp) {
      return {state: 'dirty', label: '上游/参数已改 · 待重拆'};
    }
    return {state: 'ready', label: `已拆 ${layers.length} 个图层`};
  }

  if (node.type === 'live2d_rig') {
    if (node.data?.runtimeStatus) {
      return {state: 'running', label: node.data.runtimeStatus};
    }
    const layersEdge = incomingEdges(graph, nodeId, 'layers2d')[0];
    const upLayers = layersEdge ? getNode(graph, layersEdge.fromNode) : null;
    const upLayerCount = Array.isArray(upLayers?.data?.layers)
      ? upLayers.data.layers.filter(l => l?.doc?.sha256 || l?.doc?.path).length
      : 0;
    const hasRig = Boolean(node.data?.rigDoc?.sha256 || node.data?.rigDoc?.path);
    if (!upLayerCount && !hasRig) return {state: 'waiting', label: '等待上游 2.5D 分层图层'};
    if (!hasRig) return {state: 'dirty', label: '图层已就绪 · 待绑骨'};
    const curStamp = nodeInputStamp(graph, nodeId);
    if (node.data?.completedStamp && node.data.completedStamp !== curStamp) {
      return {state: 'dirty', label: '图层/参数已改 · 待更新'};
    }
    const score = node.data?.audit?.score;
    return Number.isFinite(score)
      ? {state: 'ready', label: `皮套就绪 (${Math.round(score)}/100)`}
      : {state: 'ready', label: '2.5D 皮套已就绪'};
  }

  if (node.type === 'live2d_export') {
    const conn = connectedLive2DRigNode(graph, nodeId);
    const hasRig = Boolean(conn?.rigNode?.data?.rigDoc?.sha256 || conn?.rigNode?.data?.rigDoc?.path);
    const layerCount = Array.isArray(conn?.layersNode?.data?.layers)
      ? conn.layersNode.data.layers.filter(l => l?.doc?.sha256 || l?.doc?.path).length
      : 0;
    if (!hasRig && !layerCount) return {state: 'waiting', label: '等待 2.5D 皮套模型接入'};
    if (!hasRig) return {state: 'waiting', label: '等待上游完成 2.5D 绑骨'};
    if (node.data?.exportRecord?.sourceStamp && node.data.exportRecord.sourceStamp === nodeInputStamp(graph, nodeId)) {
      return {state: 'ready', label: '已导出 PSD 与皮套包'};
    }
    return {state: 'dirty', label: `已接入 (${layerCount}层) · 可导出 PSD`};
  }

  return {state: 'empty', label: ''};
}

const isLive2DGenerationNode = n => n.type === 'live2d_layers' || n.type === 'live2d_rig';
const isViewGenerationNode = n => n.type === 'part_views' || n.type === 'balance_views' || isLive2DGenerationNode(n);

export function isAiPipelineNode(node) {
  return isViewGenerationNode(node) || ['auto_split', 'part_design', 'blender_model', 'model_scorer', 'clay_assembly'].includes(node.type);
}

// Layering and rigging share one registration step. Include only directly paired nodes
// so prompts, execution locks and hot reload agree even when only one half is dirty.
function viewSelection(graph, targets) {
  if (!targets.some(isLive2DGenerationNode)) return {targets};
  const paired = new Map(targets.map(n => [n.id, n]));
  for (const node of targets) {
    if (node.type === 'live2d_layers') {
      for (const edge of outgoingEdges(graph, node.id, 'layers2d')) {
        const rig = getNode(graph, edge.toNode);
        if (rig?.type === 'live2d_rig') paired.set(rig.id, rig);
      }
    } else if (node.type === 'live2d_rig') {
      const layers = resolveUpstreamLive2DLayersNode(graph, node.id);
      if (layers) paired.set(layers.id, layers);
    }
  }
  return {targets: [...paired.values()], subStage: targets.every(isLive2DGenerationNode) ? 'live2d' : 'views'};
}

/**
 * Selects target AI pipeline nodes across the full BlenderMCP Auto-AI-Model lifecycle:
 *   0. `auto_split` (dirty BOM split)
 *   1. `part_design` (dirty initial split or refinement)
 *   1.5 `await_confirm` (part_design ready but requireConfirm && !confirmed -> wait for user confirmation!)
 *   2. `views` (dirty part_views / balance_views whose upstream part_design is confirmed, and Live2D layer/rig pairs)
 *   3. `blender_mcp` (Stage 1: per-part clay) -> `clay_assembly` (Stage 2: multi-part non-merging clay alignment) -> `blender_mcp` (Stage 3: per-part coloring & Stage 4: per-part material)
 */
export function selectAiPipelineTargets(graph, targetNodeIds = null) {
  const nodes = graph?.nodes || [];
  const autoSplitNodes = nodes.filter(n => n.type === 'auto_split');
  const designNodes = nodes.filter(n => n.type === 'part_design');
  const viewNodes = nodes.filter(isViewGenerationNode);
  const blenderNodes = nodes.filter(n => n.type === 'blender_model');
  const scorerNodes = nodes.filter(n => n.type === 'model_scorer');
  const clayAsmNodes = nodes.filter(n => n.type === 'clay_assembly');
  const allAiNodes = nodes.filter(isAiPipelineNode);

  if (Array.isArray(targetNodeIds) && targetNodeIds.length > 0) {
    const idSet = new Set(targetNodeIds);
    const chosen = allAiNodes.filter(n => idSet.has(n.id));
    if (chosen.some(n => n.type === 'auto_split')) {
      return {stage: 'auto_split', targets: chosen.filter(n => n.type === 'auto_split'), deferredViewCount: 0, pendingConfirmNodes: []};
    }
    if (chosen.some(n => n.type === 'clay_assembly')) {
      const caNode = chosen.find(n => n.type === 'clay_assembly');
      const parts = connectedClayAssemblyParts(graph, caNode.id).map(p => p.meshNode).filter(Boolean);
      const targets = parts.length ? parts : blenderNodes;
      return {stage: 'clay_assembly', targets, clayAssemblyNode: caNode, deferredViewCount: 0, pendingConfirmNodes: []};
    }
    if (chosen.some(n => n.type === 'blender_model' || n.type === 'model_scorer')) {
      const pairIds = new Set();
      for (const n of chosen) {
        if (n.type === 'blender_model') {
          pairIds.add(n.id);
        } else if (n.type === 'model_scorer') {
          const up = resolveUpstreamMeshNode(graph, n.id);
          pairIds.add(up?.type === 'blender_model' ? up.id : n.id);
        }
      }
      const bmTargets = [...pairIds].map(id => getNode(graph, id)).filter(Boolean);
      if (bmTargets.length > 0 && bmTargets.every(n => n.type === 'blender_model' && n.params?.stage === 'clay_assembly')) {
        return {
          stage: 'clay_assembly',
          targets: bmTargets,
          clayAssemblyNode: clayAsmNodes[0] || null,
          deferredViewCount: 0,
          pendingConfirmNodes: [],
        };
      }
      return {stage: 'blender_mcp', targets: bmTargets, deferredViewCount: 0, pendingConfirmNodes: []};
    }
    const hasDesign = chosen.some(n => n.type === 'part_design');
    const hasViews = chosen.some(isViewGenerationNode);
    return {
      stage: hasDesign && hasViews ? 'mixed' : hasDesign ? 'part_design' : 'views',
      ...viewSelection(graph, chosen),
      deferredViewCount: 0,
      pendingConfirmNodes: [],
    };
  }

  const upstreamWholeViewNodes = viewNodes.filter(n => isUpstreamWholeViewsNode(graph, n.id));
  const downstreamViewNodes = viewNodes.filter(n => !isUpstreamWholeViewsNode(graph, n.id));
  const dirtyWholeViews = upstreamWholeViewNodes.filter(n => nodeStatus(graph, n.id).state === 'dirty');
  if (dirtyWholeViews.length > 0) {
    return {
      stage: 'views',
      subStage: 'whole_views',
      targets: dirtyWholeViews,
      deferredViewCount: downstreamViewNodes.length,
      pendingConfirmNodes: [],
    };
  }
  const pendingConfirmWholeViews = upstreamWholeViewNodes.filter(n => nodeStatus(graph, n.id).needsConfirm);
  if (pendingConfirmWholeViews.length > 0) {
    return {
      stage: 'await_confirm',
      targets: [],
      deferredViewCount: downstreamViewNodes.length,
      pendingConfirmNodes: pendingConfirmWholeViews,
    };
  }

  const dirtyAutoSplits = autoSplitNodes.filter(n => nodeStatus(graph, n.id).state === 'dirty');
  if (dirtyAutoSplits.length > 0) {
    return {stage: 'auto_split', targets: dirtyAutoSplits, deferredViewCount: downstreamViewNodes.length, pendingConfirmNodes: []};
  }

  const dirtyDesigns = designNodes.filter(n => nodeStatus(graph, n.id).state === 'dirty');
  const pendingConfirmNodes = designNodes.filter(n => nodeStatus(graph, n.id).needsConfirm);
  const dirtyViews = downstreamViewNodes.filter(n => nodeStatus(graph, n.id).state === 'dirty');
  const waitingOnDesignViews = downstreamViewNodes.filter(n => {
    if (nodeStatus(graph, n.id).state !== 'waiting') return false;
    const srcEdge = incomingEdges(graph, n.id, 'source')[0];
    const srcNode = srcEdge ? getNode(graph, srcEdge.fromNode) : null;
    return srcNode?.type === 'part_design';
  });

  if (dirtyDesigns.length > 0) {
    return {
      stage: 'part_design',
      targets: dirtyDesigns,
      deferredViewCount: dirtyViews.length + waitingOnDesignViews.length,
      pendingConfirmNodes,
    };
  }
  if (dirtyViews.length > 0) {
    return {
      stage: 'views',
      ...viewSelection(graph, dirtyViews),
      deferredViewCount: 0,
      pendingConfirmNodes,
    };
  }
  if (pendingConfirmNodes.length > 0) {
    return {
      stage: 'await_confirm',
      targets: [],
      deferredViewCount: waitingOnDesignViews.length,
      pendingConfirmNodes,
    };
  }

  // Stage 1: Finish all per-part clay models first before assembling clay parts together
  const dirtyClayModels = blenderNodes.filter(n => (n.params?.stage || 'clay') === 'clay' && nodeStatus(graph, n.id).state === 'dirty');
  if (dirtyClayModels.length > 0) {
    return {
      stage: 'blender_mcp',
      targets: dirtyClayModels,
      deferredViewCount: 0,
      pendingConfirmNodes: [],
    };
  }

  // Stage 2: Multi-part non-merging Clay Assembly Alignment before per-part coloring!
  const dirtyClayAsmNode = clayAsmNodes.find(n => nodeStatus(graph, n.id).state === 'dirty') || null;
  const pendingClayFitModels = blenderNodes.filter(
    n => n.params?.stage === 'clay_assembly' && !n.data?.completedStages?.clay_assembly && Array.isArray(n.data?.candidates) && n.data.candidates.length > 0
  );
  if (dirtyClayAsmNode || pendingClayFitModels.length > 0) {
    const targets = pendingClayFitModels.length
      ? pendingClayFitModels
      : connectedClayAssemblyParts(graph, dirtyClayAsmNode?.id).filter(p => p.hasClayMesh).map(p => p.meshNode);
    return {
      stage: 'clay_assembly',
      targets: targets.length ? targets : blenderNodes,
      clayAssemblyNode: dirtyClayAsmNode || clayAsmNodes[0] || null,
      deferredViewCount: 0,
      pendingConfirmNodes: [],
    };
  }

  // Stage 3 & 4: Per-part coloring (`coloring`) and per-part stylized PBR (`material`)
  const dirtyBlenderModels = blenderNodes.filter(n => nodeStatus(graph, n.id).state === 'dirty');
  if (dirtyBlenderModels.length > 0) {
    return {
      stage: 'blender_mcp',
      targets: dirtyBlenderModels,
      deferredViewCount: 0,
      pendingConfirmNodes: [],
    };
  }

  // Fallback when everything is clean or no source uploaded yet
  if (viewNodes.length > 0) {
    return {stage: 'views', ...viewSelection(graph, viewNodes), deferredViewCount: 0, pendingConfirmNodes: []};
  }
  if (autoSplitNodes.length > 0) {
    return {stage: 'auto_split', targets: autoSplitNodes, deferredViewCount: 0, pendingConfirmNodes: []};
  }
  if (blenderNodes.length > 0 || scorerNodes.length > 0) {
    return {stage: 'blender_mcp', targets: blenderNodes.length ? blenderNodes : scorerNodes, deferredViewCount: 0, pendingConfirmNodes: []};
  }
  return {stage: 'part_design', targets: designNodes, deferredViewCount: 0, pendingConfirmNodes: []};
}

export function selectAi2DTargets(graph, targetNodeIds = null) {
  return selectAiPipelineTargets(graph, targetNodeIds);
}

/**
 * Resolves which of the 5 isolated `agy` CLI sessions (`split` | `views` | `clay` | `uv_coloring` | `scoring`)
 * owns the target selection or current pipeline step.
 */
export function selectAgyStageExecution(graph, targetNodeIds = null, explicitStage = null) {
  const nodes = graph?.nodes || [];
  const autoSplitNodes = nodes.filter(n => n.type === 'auto_split');
  const designNodes = nodes.filter(n => n.type === 'part_design');
  const viewNodes = nodes.filter(isViewGenerationNode);
  const blenderNodes = nodes.filter(n => n.type === 'blender_model');
  const scorerNodes = nodes.filter(n => n.type === 'model_scorer');
  const clayAsmNodes = nodes.filter(n => n.type === 'clay_assembly');
  const retextureNodes = nodes.filter(n => n.type === 'tripo_retexture');

  const isValidExplicit = AGY_STAGE_IDS.includes(explicitStage);
  const upstreamWholeViewNodes = viewNodes.filter(n => isUpstreamWholeViewsNode(graph, n.id));
  const downstreamViewNodes = viewNodes.filter(n => !isUpstreamWholeViewsNode(graph, n.id));
  const pendingConfirmWholeViews = upstreamWholeViewNodes.filter(n => nodeStatus(graph, n.id).needsConfirm);
  const pendingConfirmNodes = designNodes.filter(n => nodeStatus(graph, n.id).needsConfirm);
  const waitingOnDesignViews = downstreamViewNodes.filter(n => {
    if (nodeStatus(graph, n.id).state !== 'waiting') return false;
    const srcEdge = incomingEdges(graph, n.id, 'source')[0];
    const srcNode = srcEdge ? getNode(graph, srcEdge.fromNode) : null;
    return srcNode?.type === 'part_design';
  });

  // Helper: pick nodes matching a stage when explicitStage is requested
  const collectForStage = (stageId, filteredIds = null) => {
    const idFilter = Array.isArray(filteredIds) && filteredIds.length > 0 ? new Set(filteredIds) : null;
    const matchId = n => !idFilter || idFilter.has(n.id);

    if (stageId === 'split') {
      const splits = autoSplitNodes.filter(matchId);
      const designs = designNodes.filter(matchId);
      const dirtySplits = splits.filter(n => nodeStatus(graph, n.id).state === 'dirty');
      if (dirtySplits.length > 0) {
        return {stage: 'split', subStage: 'auto_split', targets: dirtySplits, clayAssemblyNode: null, deferredViewCount: downstreamViewNodes.length, pendingConfirmNodes, awaitConfirm: false};
      }
      const dirtyDesigns = designs.filter(n => nodeStatus(graph, n.id).state === 'dirty');
      if (dirtyDesigns.length > 0) {
        return {stage: 'split', subStage: 'part_design', targets: dirtyDesigns, clayAssemblyNode: null, deferredViewCount: downstreamViewNodes.length, pendingConfirmNodes, awaitConfirm: false};
      }
      if (idFilter) {
        const chosen = [...splits, ...designs];
        if (chosen.length > 0) {
          const subStage = chosen.some(n => n.type === 'auto_split') ? 'auto_split' : 'part_design';
          return {stage: 'split', subStage, targets: chosen, clayAssemblyNode: null, deferredViewCount: downstreamViewNodes.length, pendingConfirmNodes, awaitConfirm: false};
        }
      }
      const fallback = autoSplitNodes.length ? autoSplitNodes : designNodes;
      return {
        stage: 'split',
        subStage: autoSplitNodes.length && !designNodes.length ? 'auto_split' : (designNodes.length ? 'part_design' : 'auto_split'),
        targets: fallback,
        clayAssemblyNode: null,
        deferredViewCount: downstreamViewNodes.length,
        pendingConfirmNodes,
        awaitConfirm: false,
      };
    }

    if (stageId === 'views') {
      const views = viewNodes.filter(matchId);
      const whole = views.filter(n => isUpstreamWholeViewsNode(graph, n.id));
      const part = views.filter(n => !isUpstreamWholeViewsNode(graph, n.id));
      const dirtyWhole = whole.filter(n => nodeStatus(graph, n.id).state === 'dirty');
      if (dirtyWhole.length > 0) {
        return {stage: 'views', subStage: 'whole_views', targets: dirtyWhole, clayAssemblyNode: null, deferredViewCount: 0, pendingConfirmNodes: pendingConfirmWholeViews, awaitConfirm: false};
      }
      const dirtyPart = part.filter(n => nodeStatus(graph, n.id).state === 'dirty');
      const targets = idFilter && views.some(isLive2DGenerationNode)
        ? views
        : dirtyPart.length ? dirtyPart : views.length ? views : viewNodes;
      const allWhole = targets.length > 0 && targets.every(n => isUpstreamWholeViewsNode(graph, n.id));
      return {
        stage: 'views',
        subStage: allWhole ? 'whole_views' : 'views',
        ...viewSelection(graph, targets),
        clayAssemblyNode: null,
        deferredViewCount: 0,
        pendingConfirmNodes: allWhole ? pendingConfirmWholeViews : pendingConfirmNodes,
        awaitConfirm: false,
      };
    }

    if (stageId === 'clay') {
      const chosenCa = clayAsmNodes.filter(matchId);
      const chosenBm = blenderNodes.filter(matchId);
      // If user explicitly targeted clay_assembly or all pending clay models are in clay_assembly
      if (idFilter && chosenCa.length > 0 && chosenBm.length === 0) {
        const caNode = chosenCa[0];
        const parts = connectedClayAssemblyParts(graph, caNode.id).map(p => p.meshNode).filter(Boolean);
        return {
          stage: 'clay',
          subStage: 'clay_assembly',
          targets: parts.length ? parts : blenderNodes,
          clayAssemblyNode: caNode,
          deferredViewCount: 0,
          pendingConfirmNodes: [],
          awaitConfirm: false,
        };
      }
      const clayModels = (chosenBm.length ? chosenBm : blenderNodes).filter(n => (n.params?.stage || 'clay') === 'clay');
      const dirtyClay = clayModels.filter(n => nodeStatus(graph, n.id).state === 'dirty');
      if (dirtyClay.length > 0) {
        return {stage: 'clay', subStage: 'clay', targets: dirtyClay, clayAssemblyNode: null, deferredViewCount: 0, pendingConfirmNodes: [], awaitConfirm: false};
      }
      const clayAsmModels = (chosenBm.length ? chosenBm : blenderNodes).filter(
        n => n.params?.stage === 'clay_assembly' && !n.data?.completedStages?.clay_assembly && Array.isArray(n.data?.candidates) && n.data.candidates.length > 0
      );
      const dirtyCa = (chosenCa.length ? chosenCa : clayAsmNodes).find(n => nodeStatus(graph, n.id).state === 'dirty') || null;
      if (clayAsmModels.length > 0 || dirtyCa) {
        const caNode = dirtyCa || chosenCa[0] || clayAsmNodes[0] || null;
        const tgs = clayAsmModels.length
          ? clayAsmModels
          : caNode
            ? connectedClayAssemblyParts(graph, caNode.id).filter(p => p.hasClayMesh).map(p => p.meshNode)
            : [];
        return {
          stage: 'clay',
          subStage: 'clay_assembly',
          targets: tgs.length ? tgs : (chosenBm.length ? chosenBm : blenderNodes),
          clayAssemblyNode: caNode,
          deferredViewCount: 0,
          pendingConfirmNodes: [],
          awaitConfirm: false,
        };
      }
      const fallbackModels = chosenBm.length ? chosenBm : blenderNodes;
      return {stage: 'clay', subStage: 'clay', targets: fallbackModels, clayAssemblyNode: null, deferredViewCount: 0, pendingConfirmNodes: [], awaitConfirm: false};
    }

    if (stageId === 'uv_coloring') {
      const chosenBm = blenderNodes.filter(matchId);
      const chosenRetex = retextureNodes.filter(matchId);
      if (idFilter && chosenRetex.length > 0 && chosenBm.length === 0) {
        return {stage: 'uv_coloring', subStage: 'coloring', targets: chosenRetex, clayAssemblyNode: null, deferredViewCount: 0, pendingConfirmNodes: [], awaitConfirm: false};
      }
      const pool = chosenBm.length ? chosenBm : blenderNodes;
      const colorMatModels = pool.filter(n => n.params?.stage === 'coloring' || n.params?.stage === 'material');
      const dirtyColorMat = colorMatModels.filter(n => nodeStatus(graph, n.id).state === 'dirty');
      const targets = dirtyColorMat.length > 0 ? dirtyColorMat : colorMatModels.length > 0 ? colorMatModels : pool;
      const hasMat = targets.some(n => n.params?.stage === 'material');
      const allMat = targets.length > 0 && targets.every(n => n.params?.stage === 'material');
      return {
        stage: 'uv_coloring',
        subStage: allMat ? 'material' : (hasMat ? 'coloring' : 'coloring'),
        targets,
        clayAssemblyNode: null,
        deferredViewCount: 0,
        pendingConfirmNodes: [],
        awaitConfirm: false,
      };
    }

    // stageId === 'scoring'
    const chosenPd = designNodes.filter(matchId);
    const chosenViews = viewNodes.filter(n => !isLive2DGenerationNode(n) && matchId(n));
    const chosenSc = scorerNodes.filter(matchId);
    const chosenBm = blenderNodes.filter(matchId);
    if (idFilter && chosenPd.length > 0 && chosenSc.length === 0 && chosenBm.length === 0 && chosenViews.length === 0) {
      return {stage: 'scoring', subStage: 'split_audit', targets: chosenPd, clayAssemblyNode: null, deferredViewCount: 0, pendingConfirmNodes: [], awaitConfirm: false};
    }
    if (idFilter && chosenViews.length > 0 && chosenSc.length === 0 && chosenBm.length === 0 && chosenPd.length === 0) {
      return {stage: 'scoring', subStage: 'views_audit', targets: chosenViews, clayAssemblyNode: null, deferredViewCount: 0, pendingConfirmNodes: [], awaitConfirm: false};
    }
    const poolSc = chosenSc.length ? chosenSc : scorerNodes;
    const mappedFromModels = idFilter
      ? blenderNodes
          .filter(bm => idFilter.has(bm.id))
          .map(bm => resolveDownstreamScorerNode(graph, bm.id))
          .filter(Boolean)
      : [];
    const combined = poolSc.length ? poolSc : mappedFromModels;
    const readyToScore = combined.filter(sc => {
      const up = resolveUpstreamMeshNode(graph, sc.id);
      return Array.isArray(up?.data?.candidates) && up.data.candidates.length > 0;
    });
    const dirtyScorers = readyToScore.filter(sc => nodeStatus(graph, sc.id).state === 'dirty');
    if (!idFilter && dirtyScorers.length === 0) {
      const auditDesigns = designNodes.filter(pd => {
        const st = nodeStatus(graph, pd.id);
        return Boolean(pd.data?.image?.sha256) && !pd.data?.confirmed && (st.needsSplitAudit || (pd.params?.enableSplitAudit && !splitAuditPassed(pd)));
      });
      if (auditDesigns.length > 0) {
        return {stage: 'scoring', subStage: 'split_audit', targets: auditDesigns, clayAssemblyNode: null, deferredViewCount: 0, pendingConfirmNodes: [], awaitConfirm: false};
      }
      const auditViews = viewNodes.filter(vn => {
        if (isLive2DGenerationNode(vn)) return false;
        const st = nodeStatus(graph, vn.id);
        const filledAll = getViewKeysForNode(vn).every(k => vn.data?.views?.[k]?.sha256);
        return filledAll && !vn.data?.confirmed && (st.needsViewsAudit || (vn.params?.enableViewsAudit && !st.viewsAuditPassed));
      });
      if (auditViews.length > 0) {
        return {stage: 'scoring', subStage: 'views_audit', targets: auditViews, clayAssemblyNode: null, deferredViewCount: 0, pendingConfirmNodes: [], awaitConfirm: false};
      }
    }
    const targets = dirtyScorers.length > 0 ? dirtyScorers : readyToScore.length > 0 ? readyToScore : combined;
    return {stage: 'scoring', subStage: 'scoring', targets, clayAssemblyNode: null, deferredViewCount: 0, pendingConfirmNodes: [], awaitConfirm: false};
  };

  if (isValidExplicit) {
    return collectForStage(explicitStage, targetNodeIds);
  }

  // Node-specific routing without explicitStage
  if (Array.isArray(targetNodeIds) && targetNodeIds.length > 0) {
    const idSet = new Set(targetNodeIds);
    const chosen = nodes.filter(n => idSet.has(n.id));
    if (chosen.some(n => n.type === 'auto_split' || n.type === 'part_design')) {
      return collectForStage('split', targetNodeIds);
    }
    if (chosen.some(isViewGenerationNode)) {
      return collectForStage('views', targetNodeIds);
    }
    if (chosen.some(n => n.type === 'model_scorer')) {
      return collectForStage('scoring', targetNodeIds);
    }
    if (chosen.some(n => n.type === 'clay_assembly')) {
      return collectForStage('clay', targetNodeIds);
    }
    if (chosen.some(n => n.type === 'tripo_retexture')) {
      return collectForStage('uv_coloring', targetNodeIds);
    }
    if (chosen.some(n => n.type === 'blender_model')) {
      const bms = chosen.filter(n => n.type === 'blender_model');
      const isUvStage = bms.some(n => n.params?.stage === 'coloring' || n.params?.stage === 'material');
      return collectForStage(isUvStage ? 'uv_coloring' : 'clay', targetNodeIds);
    }
  }

  // Auto pipeline progression across the 5 sessions
  const dirtyWholeViews = upstreamWholeViewNodes.filter(n => nodeStatus(graph, n.id).state === 'dirty');
  if (dirtyWholeViews.length > 0) {
    return {
      stage: 'views',
      subStage: 'whole_views',
      targets: dirtyWholeViews,
      clayAssemblyNode: null,
      deferredViewCount: downstreamViewNodes.length,
      pendingConfirmNodes: pendingConfirmWholeViews,
      awaitConfirm: false,
    };
  }
  const needsViewsAuditWhole = upstreamWholeViewNodes.filter(n => nodeStatus(graph, n.id).needsViewsAudit);
  if (needsViewsAuditWhole.length > 0) {
    return {
      stage: 'scoring',
      subStage: 'views_audit',
      targets: needsViewsAuditWhole,
      clayAssemblyNode: null,
      deferredViewCount: downstreamViewNodes.length,
      pendingConfirmNodes: pendingConfirmWholeViews,
      awaitConfirm: false,
    };
  }
  if (pendingConfirmWholeViews.length > 0) {
    return {
      stage: 'views',
      subStage: 'await_confirm',
      targets: [],
      clayAssemblyNode: null,
      deferredViewCount: downstreamViewNodes.length,
      pendingConfirmNodes: pendingConfirmWholeViews,
      awaitConfirm: true,
    };
  }
  const dirtyAutoSplits = autoSplitNodes.filter(n => nodeStatus(graph, n.id).state === 'dirty');
  if (dirtyAutoSplits.length > 0) {
    return {stage: 'split', subStage: 'auto_split', targets: dirtyAutoSplits, clayAssemblyNode: null, deferredViewCount: downstreamViewNodes.length, pendingConfirmNodes, awaitConfirm: false};
  }
  const dirtyDesigns = designNodes.filter(n => nodeStatus(graph, n.id).state === 'dirty');
  if (dirtyDesigns.length > 0) {
    return {
      stage: 'split',
      subStage: 'part_design',
      targets: dirtyDesigns,
      clayAssemblyNode: null,
      deferredViewCount: downstreamViewNodes.length,
      pendingConfirmNodes,
      awaitConfirm: false,
    };
  }
  const needsSplitAuditDesigns = designNodes.filter(n => nodeStatus(graph, n.id).needsSplitAudit);
  if (needsSplitAuditDesigns.length > 0) {
    return {
      stage: 'scoring',
      subStage: 'split_audit',
      targets: needsSplitAuditDesigns,
      clayAssemblyNode: null,
      deferredViewCount: downstreamViewNodes.length,
      pendingConfirmNodes,
      awaitConfirm: false,
    };
  }
  const dirtyViews = downstreamViewNodes.filter(n => nodeStatus(graph, n.id).state === 'dirty');
  if (dirtyViews.length > 0) {
    return {stage: 'views', subStage: 'views', ...viewSelection(graph, dirtyViews), clayAssemblyNode: null, deferredViewCount: 0, pendingConfirmNodes, awaitConfirm: false};
  }
  const needsViewsAuditParts = downstreamViewNodes.filter(n => nodeStatus(graph, n.id).needsViewsAudit);
  if (needsViewsAuditParts.length > 0) {
    return {
      stage: 'scoring',
      subStage: 'views_audit',
      targets: needsViewsAuditParts,
      clayAssemblyNode: null,
      deferredViewCount: 0,
      pendingConfirmNodes,
      awaitConfirm: false,
    };
  }
  if (pendingConfirmNodes.length > 0) {
    return {
      stage: 'split',
      subStage: 'await_confirm',
      targets: [],
      clayAssemblyNode: null,
      deferredViewCount: waitingOnDesignViews.length,
      pendingConfirmNodes,
      awaitConfirm: true,
    };
  }

  // Clay stage: dirty clay models -> then clay models needing initial clay scoring -> then clay_assembly
  const dirtyClayModels = blenderNodes.filter(n => (n.params?.stage || 'clay') === 'clay' && nodeStatus(graph, n.id).state === 'dirty');
  const unbuiltClay = dirtyClayModels.filter(n => !(Array.isArray(n.data?.candidates) && n.data.candidates.length > 0));
  if (unbuiltClay.length > 0) {
    return {stage: 'clay', subStage: 'clay', targets: unbuiltClay, clayAssemblyNode: null, deferredViewCount: 0, pendingConfirmNodes: [], awaitConfirm: false};
  }
  const unscoredClayScorers = scorerNodes.filter(sc => {
    const up = resolveUpstreamMeshNode(graph, sc.id);
    return up?.type === 'blender_model' && (up.params?.stage || 'clay') === 'clay'
      && Array.isArray(up.data?.candidates) && up.data.candidates.length > 0
      && nodeStatus(graph, sc.id).state === 'dirty';
  });
  if (unscoredClayScorers.length > 0) {
    return {stage: 'scoring', subStage: 'scoring', targets: unscoredClayScorers, clayAssemblyNode: null, deferredViewCount: 0, pendingConfirmNodes: [], awaitConfirm: false};
  }
  if (dirtyClayModels.length > 0) {
    return {stage: 'clay', subStage: 'clay', targets: dirtyClayModels, clayAssemblyNode: null, deferredViewCount: 0, pendingConfirmNodes: [], awaitConfirm: false};
  }

  const dirtyClayAsmNode = clayAsmNodes.find(n => nodeStatus(graph, n.id).state === 'dirty') || null;
  const pendingClayFitModels = blenderNodes.filter(
    n => n.params?.stage === 'clay_assembly' && !n.data?.completedStages?.clay_assembly && Array.isArray(n.data?.candidates) && n.data.candidates.length > 0
  );
  if (dirtyClayAsmNode || pendingClayFitModels.length > 0) {
    const targets = pendingClayFitModels.length
      ? pendingClayFitModels
      : connectedClayAssemblyParts(graph, dirtyClayAsmNode?.id).filter(p => p.hasClayMesh).map(p => p.meshNode);
    return {
      stage: 'clay',
      subStage: 'clay_assembly',
      targets: targets.length ? targets : blenderNodes,
      clayAssemblyNode: dirtyClayAsmNode || clayAsmNodes[0] || null,
      deferredViewCount: 0,
      pendingConfirmNodes: [],
      awaitConfirm: false,
    };
  }

  // UV & Coloring / Material stages
  const dirtyUvModels = blenderNodes.filter(
    n => (n.params?.stage === 'coloring' || n.params?.stage === 'material') && nodeStatus(graph, n.id).state === 'dirty'
  );
  const readyToScoreUv = scorerNodes.filter(sc => {
    const up = resolveUpstreamMeshNode(graph, sc.id);
    if (!up || up.type !== 'blender_model') return false;
    const st = up.params?.stage || 'clay';
    if (st !== 'coloring' && st !== 'material') return false;
    return Array.isArray(up.data?.candidates) && up.data.candidates.length > 0 && nodeStatus(graph, sc.id).state === 'dirty' && sc.data?.evaluatedStage !== st;
  });
  if (readyToScoreUv.length > 0) {
    return {stage: 'scoring', subStage: 'scoring', targets: readyToScoreUv, clayAssemblyNode: null, deferredViewCount: 0, pendingConfirmNodes: [], awaitConfirm: false};
  }
  if (dirtyUvModels.length > 0) {
    const allMat = dirtyUvModels.every(n => n.params?.stage === 'material');
    return {stage: 'uv_coloring', subStage: allMat ? 'material' : 'coloring', targets: dirtyUvModels, clayAssemblyNode: null, deferredViewCount: 0, pendingConfirmNodes: [], awaitConfirm: false};
  }

  const anyDirtyScorers = scorerNodes.filter(sc => nodeStatus(graph, sc.id).state === 'dirty');
  if (anyDirtyScorers.length > 0) {
    return {stage: 'scoring', subStage: 'scoring', targets: anyDirtyScorers, clayAssemblyNode: null, deferredViewCount: 0, pendingConfirmNodes: [], awaitConfirm: false};
  }

  // Fallbacks
  if (autoSplitNodes.length > 0) return collectForStage('split');
  if (designNodes.length > 0) return collectForStage('split');
  if (viewNodes.length > 0) return collectForStage('views');
  if (blenderNodes.length > 0) return collectForStage('clay');
  if (scorerNodes.length > 0) return collectForStage('scoring');
  return {stage: 'split', subStage: 'part_design', targets: [], clayAssemblyNode: null, deferredViewCount: 0, pendingConfirmNodes: [], awaitConfirm: false};
}

export function resolveAgySessionStage(graph, targetNodeIds = null, explicitStage = null) {
  return selectAgyStageExecution(graph, targetNodeIds, explicitStage).stage;
}

/**
 * Lists all upstream part branches wired into a `clay_assembly` node (including parts still pending clay generation),
 * preserving each part as an independent branch for subsequent per-part coloring.
 */
export function connectedClayAssemblyParts(graph, clayAssemblyNodeId = null) {
  const caNode = clayAssemblyNodeId
    ? getNode(graph, clayAssemblyNodeId)
    : graph?.nodes?.find(n => n.type === 'clay_assembly') || graph?.nodes?.find(n => n.type === 'assembly_export');
  if (!caNode) return [];
  const edges = incomingEdges(graph, caNode.id, 'meshes');
  const out = [];
  const seen = new Set();
  let idx = 0;
  for (const e of edges) {
    for (const {meshNode: mn, scorerNode} of resolveUpstreamMeshEntries(graph, e.fromNode)) {
      if (!mn || seen.has(mn.id)) continue;
      seen.add(mn.id);
      const cands = Array.isArray(mn.data?.candidates) ? mn.data.candidates : [];
      const chosen = cands.find(c => c.id === mn.data?.selectedId) || cands[0] || null;
      const pvNode = resolveUpstreamViewsNode(graph, mn.id);
      const partLabel = pvNode?.params?.partName || mn.params?.title || `部件 ${idx + 1}`;
      out.push({
        meshNodeId: mn.id,
        meshNode: mn,
        scorerNode: scorerNode || null,
        pvNode: pvNode || null,
        partLabel,
        hasClayMesh: Boolean(chosen),
        clayPassed: Boolean(mn.data?.completedStages?.clay),
        clayAssemblyDone: Boolean(mn.data?.completedStages?.clay_assembly),
        stage: mn.params?.stage || 'clay',
        candidate: chosen,
        index: idx++,
      });
    }
  }
  return out;
}

/**
 * Confirms the non-destructive Clay Assembly stage and advances participating `blender_model`
 * nodes to Stage 3 `coloring` (per-part coloring) while keeping all parts completely separate!
 */
export function confirmClayAssemblyAndAdvanceToColoring(graph, targetNodeIds = null, {allowWithoutMesh = false} = {}) {
  const nodes = graph?.nodes || [];
  let targetModels = [];
  let touchedClayAsmNodes = [];

  if (Array.isArray(targetNodeIds) && targetNodeIds.length > 0) {
    const seen = new Set();
    for (const tid of targetNodeIds) {
      const n = getNode(graph, tid);
      if (!n) continue;
      if (n.type === 'clay_assembly') {
        touchedClayAsmNodes.push(n);
        for (const part of connectedClayAssemblyParts(graph, n.id)) {
          if (part.meshNode?.type === 'blender_model' && !seen.has(part.meshNode.id)) {
            seen.add(part.meshNode.id);
            targetModels.push(part.meshNode);
          }
        }
      } else if (n.type === 'blender_model' && !seen.has(n.id)) {
        seen.add(n.id);
        targetModels.push(n);
      } else if (n.type === 'model_scorer' || n.type === 'model_preview') {
        const up = resolveUpstreamMeshNode(graph, n.id);
        if (up?.type === 'blender_model' && !seen.has(up.id)) {
          seen.add(up.id);
          targetModels.push(up);
        }
      }
    }
  }

  if (!targetModels.length) {
    targetModels = nodes.filter(n => n.type === 'blender_model');
  }
  if (!touchedClayAsmNodes.length) {
    touchedClayAsmNodes = nodes.filter(n => n.type === 'clay_assembly');
  }

  const advancedNodeIds = [];
  for (const bm of targetModels) {
    const hasMesh = Array.isArray(bm.data?.candidates) && bm.data.candidates.length > 0;
    const curStage = bm.params?.stage || 'clay';
    const eligible = allowWithoutMesh || hasMesh || Boolean(bm.data?.completedStages?.clay) || curStage === 'clay_assembly';
    if (!eligible) continue;
    bm.data ??= {};
    bm.data.completedStages ??= {clay: false, clay_assembly: false, coloring: false, material: false};
    if (hasMesh) bm.data.completedStages.clay = true;
    bm.data.completedStages.clay_assembly = true;
    if (curStage === 'clay' || curStage === 'clay_assembly') {
      bm.params.stage = 'coloring';
    }
    bm.data.completedStamp = nodeInputStamp(graph, bm.id);
    advancedNodeIds.push(bm.id);
  }

  for (const ca of touchedClayAsmNodes) {
    ca.data ??= {};
    ca.data.confirmed = true;
    ca.data.completedStamp = nodeInputStamp(graph, ca.id);
  }

  return {advancedCount: advancedNodeIds.length, advancedNodeIds};
}

/**
 * Lists all mesh nodes wired into the Assembly node (including BlenderMCP, Scorer, Preview & Clay-Assembly passthrough)
 * that currently have a valid 3D candidate.
 */
export function connectedAssemblyMeshes(graph, assemblyNodeId = null) {
  const asm = assemblyNodeId ? getNode(graph, assemblyNodeId) : graph?.nodes?.find(n => n.type === 'assembly_export');
  if (!asm) return [];
  const edges = incomingEdges(graph, asm.id, 'meshes');
  const out = [];
  const seenProducers = new Set();
  let idx = 0;
  for (const e of edges) {
    const directNode = getNode(graph, e.fromNode);
    if (!directNode || !isMeshNodeType(directNode.type)) continue;
    for (const {meshNode: mn, scorerNode} of resolveUpstreamMeshEntries(graph, directNode.id)) {
      if (!mn || seenProducers.has(mn.id)) continue;
      const cands = mn.data?.candidates || [];
      if (!cands.length) continue;
      seenProducers.add(mn.id);
      const chosen = cands.find(c => c.id === mn.data.selectedId) || cands[0];
      const pvNode = resolveUpstreamViewsNode(graph, mn.id);
      const partLabel = pvNode?.params?.partName || mn.params?.title || `部件 ${idx + 1}`;
      out.push({
        meshNodeId: mn.id,
        scorerNodeId: scorerNode?.id || null,
        sourceType: mn.type,
        partLabel,
        candidate: chosen,
        scoreInfo: scorerNode
          ? {
              stage: scorerNode.data?.evaluatedStage || mn.params?.stage || 'clay',
              score: scorerNode.data?.currentScore ?? null,
              targetScore: effectiveThresholdForStage(scorerNode, scorerNode.data?.evaluatedStage || mn.params?.stage || 'clay'),
              passed: scorerPassed(scorerNode, graph),
              allStagesPassed: scorerAllStagesPassed(scorerNode, graph),
            }
          : null,
        index: idx++,
      });
    }
  }
  return out;
}

export function connectedAssemblyGuide(graph, assemblyNodeId = null) {
  const asm = assemblyNodeId ? getNode(graph, assemblyNodeId) : graph?.nodes?.find(n => n.type === 'assembly_export');
  if (!asm) return null;
  const edge = incomingEdges(graph, asm.id, 'guide')[0];
  const bn = edge ? getNode(graph, edge.fromNode) : null;
  if (!bn || bn.type !== 'balance_views') return null;
  if (!getViewKeysForNode(bn).every(k => bn.data?.views?.[k]?.sha256)) return null;
  return bn.data.views;
}

/**
 * Finds the active or export-connected `live2d_rig` node and its upstream `live2d_layers` node.
 * Accepts an optional `live2d_export`, `live2d_rig`, or `live2d_layers` nodeId.
 */
export function connectedLive2DRigNode(graph, exportNodeId = null) {
  if (!graph || !Array.isArray(graph.nodes)) return null;
  const buildResult = (exportNode, rigNode, layersNode) => {
    const resolvedLayers = layersNode || (rigNode ? resolveUpstreamLive2DLayersNode(graph, rigNode.id) : null);
    const srcEdge = resolvedLayers ? incomingEdges(graph, resolvedLayers.id, 'source')[0] : null;
    const styleEdge = resolvedLayers ? incomingEdges(graph, resolvedLayers.id, 'style')[0] : null;
    return {
      exportNode: exportNode || null,
      rigNode: rigNode || null,
      layersNode: resolvedLayers || null,
      sourceNode: srcEdge ? getNode(graph, srcEdge.fromNode) : null,
      styleNode: styleEdge ? getNode(graph, styleEdge.fromNode) : null,
    };
  };

  if (exportNodeId) {
    const target = getNode(graph, exportNodeId);
    if (!target) return null;
    if (target.type === 'live2d_export') {
      const rEdge = incomingEdges(graph, target.id, 'rig2d')[0];
      const rigNode = rEdge ? getNode(graph, rEdge.fromNode) : null;
      const validRig = rigNode?.type === 'live2d_rig' ? rigNode : null;
      return buildResult(target, validRig, null);
    }
    if (target.type === 'live2d_rig') {
      const outEdge = outgoingEdges(graph, target.id, 'rig2d')[0];
      const expNode = outEdge ? getNode(graph, outEdge.toNode) : null;
      return buildResult(expNode?.type === 'live2d_export' ? expNode : null, target, null);
    }
    if (target.type === 'live2d_layers') {
      const rOut = outgoingEdges(graph, target.id, 'layers2d')[0];
      const rigNode = rOut ? getNode(graph, rOut.toNode) : null;
      const validRig = rigNode?.type === 'live2d_rig' ? rigNode : null;
      const eOut = validRig ? outgoingEdges(graph, validRig.id, 'rig2d')[0] : null;
      const expNode = eOut ? getNode(graph, eOut.toNode) : null;
      return buildResult(expNode?.type === 'live2d_export' ? expNode : null, validRig, target);
    }
    return null;
  }

  // Prefer activeLive2DRigNodeId if explicitly chosen by the user on canvas
  if (graph.activeLive2DRigNodeId) {
    const active = getNode(graph, graph.activeLive2DRigNodeId);
    if (active && isLive2DNodeType(active.type)) {
      const res = connectedLive2DRigNode(graph, active.id);
      if (res && (res.rigNode || res.layersNode)) return res;
    }
  }

  // 1. Check live2d_export nodes wired to a live2d_rig (preferring one with rigDoc or layers)
  const exports = graph.nodes.filter(n => n.type === 'live2d_export');
  const wiredExports = exports
    .map(exp => connectedLive2DRigNode(graph, exp.id))
    .filter(c => c && c.rigNode);
  if (wiredExports.length) {
    return (
      wiredExports.find(c => c.rigNode?.data?.rigDoc?.path) ||
      wiredExports.find(c => c.layersNode?.data?.layers?.length > 0) ||
      wiredExports[0]
    );
  }

  // 2. Fallback to any live2d_rig on canvas
  const rigs = graph.nodes.filter(n => n.type === 'live2d_rig');
  if (rigs.length) {
    const preferred =
      rigs.find(r => r.data?.rigDoc?.path) ||
      rigs.find(r => resolveUpstreamLive2DLayersNode(graph, r.id)?.data?.layers?.length > 0) ||
      rigs[0];
    return buildResult(exports[0] || null, preferred, null);
  }

  // 3. Fallback to any live2d_layers on canvas
  const layersNodes = graph.nodes.filter(n => n.type === 'live2d_layers');
  if (layersNodes.length) {
    const preferred = layersNodes.find(l => l.data?.layers?.length > 0) || layersNodes[0];
    return buildResult(exports[0] || null, null, preferred);
  }

  return null;
}

// The viewport can open a production branch inside any existing 3D project.
// Plan on fresh arrays so callers can snapshot undo before applying a change.
// Never reset the preset, move other nodes, or join disconnected characters.
export function planLive2DBranch(graph, selectedSourceId = null) {
  const next = {...graph, nodes: [...graph.nodes], edges: [...graph.edges]};
  const current = connectedLive2DRigNode(graph);
  const anchor = current?.rigNode || current?.layersNode || graph.nodes.find(n => n.type === 'live2d_export');
  const linked = anchor && connectedLive2DRigNode(graph, anchor.id);
  const preset = BUILTIN_BRANCH_PRESETS.find(b => b.id === 'live2d_pipeline');
  const bottom = graph.nodes.reduce((y, n) => Math.max(y, n.y + estimateNodeSize(n).height + 48), 40);
  const append = (type, x, params = {}) => {
    const node = createNode(type, x, bottom, params);
    next.nodes.push(node);
    return node;
  };
  const sources = graph.nodes.filter(n => n.type === 'source_image');
  let source = linked?.sourceNode;
  if (!source && !linked?.layersNode?.data?.masterImage && !linked?.layersNode?.data?.layers?.length) {
    source = sources.find(n => n.id === selectedSourceId) || sources.find(n => n.data?.image?.path)
      || sources[0] || append('source_image', 30);
  }
  const branch = new Map();
  for (const def of preset.nodes) {
    const existing = [linked?.layersNode, linked?.rigNode, linked?.exportNode].find(n => n?.type === def.type);
    branch.set(def.relId, existing || append(def.type, 410 + def.dx, structuredClone(def.params)));
  }
  for (const e of preset.edges) {
    connectPorts(next, branch.get(e.from).id, e.fromPort, branch.get(e.to).id, e.toPort);
  }
  const layers = [...branch.values()].find(n => n.type === 'live2d_layers');
  if (source && !linked?.sourceNode) connectPorts(next, source.id, 'image', layers.id, 'source');
  const style = graph.nodes.find(n => n.type === 'style_ref');
  if (!linked?.layersNode && style) connectPorts(next, style.id, 'style', layers.id, 'style');
  const changed = next.nodes.length !== graph.nodes.length || next.edges.length !== graph.edges.length;
  return {graph: next, changed, ...connectedLive2DRigNode(next, layers.id)};
}

function extractDocRefsDeep(val, out = [], seen = new Set()) {
  if (!val || typeof val !== 'object' || seen.has(val)) return out;
  seen.add(val);
  if (Array.isArray(val)) {
    for (const item of val) extractDocRefsDeep(item, out, seen);
    return out;
  }
  if (typeof val.path === 'string' && val.path && (typeof val.sha256 === 'string' || val.path.startsWith('documents/'))) {
    out.push(val);
    return out;
  }
  for (const child of Object.values(val)) {
    if (child && typeof child === 'object') extractDocRefsDeep(child, out, seen);
  }
  return out;
}

export async function registerGraphDocument(p, files, filename, bytes, folderTag = 'node') {
  p.documents ??= [];
  const cleanName = String(filename || 'file.bin').replace(/[\\/:*?"<>|\x00-\x1f]/g, '_').slice(0, 100) || 'file.bin';
  const docPath = `documents/node-graph/${folderTag}-${crypto.randomUUID()}/${cleanName}`;
  safePath(docPath);
  const digestHex = await sha256(bytes);
  const doc = {path: docPath, sha256: digestHex};
  p.documents.push(doc);
  files.set(docPath, bytes);
  return {path: docPath, sha256: digestHex, filename: cleanName};
}

export function collectReferencedGraphPaths(graph) {
  const used = new Set();
  for (const n of graph?.nodes || []) {
    if (n.data?.image?.path) used.add(n.data.image.path);
    if (n.data?.maskImage?.path) used.add(n.data.maskImage.path);
    if (n.data?.boardImage?.path) used.add(n.data.boardImage.path);
    if (n.data?.splitAudit?.boardImage?.path) used.add(n.data.splitAudit.boardImage.path);
    if (n.data?.viewsAudit?.boardImage?.path) used.add(n.data.viewsAudit.boardImage.path);
    if (n.data?.previewImage?.path) used.add(n.data.previewImage.path);
    if (Array.isArray(n.data?.bomParts)) {
      for (const bp of n.data.bomParts) {
        if (bp?.cropImage?.path) used.add(bp.cropImage.path);
      }
    }
    if (Array.isArray(n.data?.history)) {
      for (const h of n.data.history) {
        if (h?.boardImage?.path) used.add(h.boardImage.path);
      }
    }
    if (Array.isArray(n.data?.splitAuditHistory)) {
      for (const h of n.data.splitAuditHistory) {
        if (h?.boardImage?.path) used.add(h.boardImage.path);
      }
    }
    if (Array.isArray(n.data?.viewsAuditHistory)) {
      for (const h of n.data.viewsAuditHistory) {
        if (h?.boardImage?.path) used.add(h.boardImage.path);
      }
    }
    if (Array.isArray(n.data?.revisions)) {
      for (const rev of n.data.revisions) {
        if (rev?.path) used.add(rev.path);
      }
    }
    if (n.data?.views) {
      for (const v of Object.values(n.data.views)) {
        if (v?.path) used.add(v.path);
      }
    }
    if (Array.isArray(n.data?.candidates)) {
      for (const c of n.data.candidates) {
        if (c?.path) used.add(c.path);
        if (n.type === 'model_preview' && n.data.agentAsset?.id) {
          if (c?.script?.path) used.add(c.script.path);
          if (c?.previewImage?.path) used.add(c.previewImage.path);
          for (const image of c?.reviewImages || []) if (image?.path) used.add(image.path);
        }
        for (const r of c?.resources || []) {
          if (r?.path) used.add(r.path);
        }
      }
    }
    // 2.5D / Live2D asset references (never prune active layers, multi-view, lighting, rig/morph/manifest docs!)
    if (n.data?.masterImage?.path) used.add(n.data.masterImage.path);
    if (Array.isArray(n.data?.layers)) {
      for (const layer of n.data.layers) {
        if (layer?.doc?.path) used.add(layer.doc.path);
        else if (typeof layer?.path === 'string' && layer.path.startsWith('documents/')) used.add(layer.path);
      }
    }
    if (n.data?.multiView) {
      for (const ref of extractDocRefsDeep(n.data.multiView)) used.add(ref.path);
    }
    if (n.data?.lighting) {
      for (const ref of extractDocRefsDeep(n.data.lighting)) used.add(ref.path);
    }
    if (n.data?.rigDoc?.path) used.add(n.data.rigDoc.path);
    if (n.data?.headMorphDoc?.path) used.add(n.data.headMorphDoc.path);
    if (n.data?.manifestDoc?.path) used.add(n.data.manifestDoc.path);
  }
  return used;
}

export function pruneUnusedGraphDocuments(p, files) {
  if (!p?.documents || !p?.nodeGraph) return;
  const keep = collectReferencedGraphPaths(p.nodeGraph);
  const nextDocs = [];
  for (const d of p.documents) {
    if (!d.path.startsWith('documents/node-graph/') || keep.has(d.path)) {
      nextDocs.push(d);
    } else {
      files?.delete?.(d.path);
    }
  }
  p.documents = nextDocs;
}

export function validateNodeGraph(p) {
  const g = p?.nodeGraph;
  if (g === undefined) return;
  if (!g || g.version !== 1 || !Array.isArray(g.nodes) || g.nodes.length > 192 || !Array.isArray(g.edges) || g.edges.length > 512) {
    throw Error('Invalid nodeGraph structure.');
  }
  const docPaths = new Set((p.documents || []).map(d => d.path));
  const validPath = fp => docPaths.has(fp);
  const nodeIds = new Set();
  for (const n of g.nodes) {
    if (!n || typeof n.id !== 'string' || !n.id || nodeIds.has(n.id) || !NODE_SPECS[n.type]) {
      throw Error('Invalid node entry in nodeGraph.');
    }
    if (!Number.isFinite(n.x) || !Number.isFinite(n.y)) throw Error('Invalid node coordinates.');
    nodeIds.add(n.id);
    if (n.data?.runtimeStatus) n.data.runtimeStatus = '';
    if (n.data?.image && !validPath(n.data.image.path)) throw Error('Referenced node image file is missing.');
    if (n.data?.maskImage && !validPath(n.data.maskImage.path)) throw Error('Referenced node mask image file is missing.');
    if (n.data?.boardImage && !validPath(n.data.boardImage.path)) throw Error('Referenced scorer audit board image is missing.');
    if (n.data?.splitAudit?.boardImage && !validPath(n.data.splitAudit.boardImage.path)) throw Error('Referenced split audit board image is missing.');
    if (n.data?.viewsAudit?.boardImage && !validPath(n.data.viewsAudit.boardImage.path)) throw Error('Referenced views audit board image is missing.');
    if (n.data?.previewImage && !validPath(n.data.previewImage.path)) throw Error('Referenced clay assembly preview image is missing.');
    if (Array.isArray(n.data?.bomParts)) {
      for (const bp of n.data.bomParts) {
        if (bp?.cropImage && !validPath(bp.cropImage.path)) throw Error('Referenced BOM crop image is missing.');
      }
    }
    if (Array.isArray(n.data?.history)) {
      for (const h of n.data.history) {
        if (h?.boardImage && !validPath(h.boardImage.path)) throw Error('Referenced scorer history board image is missing.');
      }
    }
    if (Array.isArray(n.data?.splitAuditHistory)) {
      for (const h of n.data.splitAuditHistory) {
        if (h?.boardImage && !validPath(h.boardImage.path)) throw Error('Referenced split audit history board image is missing.');
      }
    }
    if (Array.isArray(n.data?.viewsAuditHistory)) {
      for (const h of n.data.viewsAuditHistory) {
        if (h?.boardImage && !validPath(h.boardImage.path)) throw Error('Referenced views audit history board image is missing.');
      }
    }
    if (Array.isArray(n.data?.revisions)) {
      for (const rev of n.data.revisions) {
        if (!rev?.path || !validPath(rev.path)) throw Error('Referenced part design revision image is missing.');
      }
    }
    if (n.data?.views) {
      for (const v of Object.values(n.data.views)) {
        if (v && !validPath(v.path)) throw Error('Referenced node view PNG is missing.');
      }
    }
    if (Array.isArray(n.data?.candidates)) {
      for (const c of n.data.candidates) {
        if (!c?.path || !validPath(c.path)) throw Error('Referenced 3D candidate FBX is missing.');
        if (n.type === 'model_preview' && n.data.agentAsset?.id) {
          if (!validPath(c.script?.path)) throw Error('Referenced Agent script is missing.');
          if (c.previewImage && !validPath(c.previewImage.path)) throw Error('Referenced Agent preview is missing.');
          for (const image of c.reviewImages || []) if (!validPath(image?.path)) throw Error('Referenced Agent review is missing.');
        }
        for (const r of c.resources || []) {
          if (!r?.path || !validPath(r.path)) throw Error('Referenced 3D texture resource is missing.');
        }
      }
    }
    if (n.data?.masterImage && !validPath(n.data.masterImage.path)) {
      throw Error('Referenced 2.5D master image is missing.');
    }
    if (Array.isArray(n.data?.layers)) {
      for (const layer of n.data.layers) {
        if (layer?.doc && !validPath(layer.doc.path)) {
          throw Error('Referenced 2.5D layer PNG is missing.');
        }
      }
    }
    if (n.data?.multiView) {
      for (const ref of extractDocRefsDeep(n.data.multiView)) {
        if (!validPath(ref.path)) throw Error('Referenced 2.5D multi-view file is missing.');
      }
    }
    if (n.data?.lighting) {
      for (const ref of extractDocRefsDeep(n.data.lighting)) {
        if (!validPath(ref.path)) throw Error('Referenced 2.5D lighting map is missing.');
      }
    }
    if (n.data?.rigDoc && !validPath(n.data.rigDoc.path)) {
      throw Error('Referenced 2.5D rig.json is missing.');
    }
    if (n.data?.headMorphDoc && !validPath(n.data.headMorphDoc.path)) {
      throw Error('Referenced 2.5D head_morph.json is missing.');
    }
    if (n.data?.manifestDoc && !validPath(n.data.manifestDoc.path)) {
      throw Error('Referenced 2.5D manifest.json is missing.');
    }
  }
  projectSettings(g);
  for (const e of g.edges) {
    if (!e || typeof e.id !== 'string' || !nodeIds.has(e.fromNode) || !nodeIds.has(e.toNode)) {
      throw Error('Invalid edge connection in nodeGraph.');
    }
  }
}
