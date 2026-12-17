import {frontPhase, getNode, incomingEdges, getViewKeysForNode, viewsAuditFresh, viewsAuditPassed} from './node-graph.mjs';
import {styleTemplate} from './style-policy.mjs';
import {frontChecksTemplate} from './front-policy.mjs';

export function styleInstructions(en) {
  return en
    ? 'Fill styleScores independently for each requested angle (0–100, replace all nulls): visible structure; palette; tone/contrast; linework; material response; detail density; art direction. Compare corresponding regions, not background or occluded surfaces. Structure, palette and weighted style must each reach 90. Report drift with view, evidence and specific fixes. No averaging across views.'
    : '逐视角独立填 styleScores（0–100，替换全部 null）：可见结构、主辅配色、明度对比、线条、材质表现、细节密度和艺术风格。只比同一可见部位，排除背景和遮挡区。结构、配色、综合画风各须达到 90，不同角度不可互相抵分。标明偏差视角、证据和具体修法。';
}

export function viewBatch(graph, node) {
  const phase = frontPhase(graph, node);
  const keys = getViewKeysForNode(node);
  const audit = viewsAuditFresh(node, graph) && !viewsAuditPassed(node, graph) ? node.data.viewsAudit : null;
  const repairs = [...new Set(audit?.repairViews || [])].filter(k => keys.includes(k) && !(phase === 'locked' && k === 'front'));
  if (phase === 'audit' || (node.data?.repairBaseline && !audit)) return {phase, keys, generate:[], register:[], needsReview:true};
  if (phase === 'repair' || phase === 'generate') return {phase, keys, frontOnly:true, generate:['front'], register:['front']};
  if (audit && keys.every(k => node.data.views?.[k]?.sha256)) {
    // Preserve the reviewer's priority, rotating only if the same angle just failed.
    const previous = repairs.indexOf(node.data.lastRepairKey);
    const key = repairs[previous + 1] || repairs[0];
    const generate = key ? [key] : [];
    return {phase, keys, repairing:true, repairs:generate, generate, register:generate};
  }
  if (phase === 'off') return {phase, keys, repairs, generate:keys, register:keys};
  const others = keys.filter(k => k !== 'front');
  const missing = others.filter(k => !node.data.views[k]?.sha256);
  const generate = missing.length ? missing : others;
  return {phase, keys, generate, register:generate};
}

export function frontReviewLines(item, en, {cliScript, normDir, normPath, graph, exportedInputs}) {
  const id = item.viewsNodeId;
  const json = `${normDir}/work/front_audit_${id}.json`;
  const file = p => String(p).replace(/\\/g, '/');
  const edge = incomingEdges(graph,id,'style')[0];
  const style = edge && getNode(graph,edge.fromNode);
  const stylePath = style?.data?.image && exportedInputs?.inputs?.find(n => n.nodeId === style.id)?.savedPath;
  return [
    en ? `### ${id} — independent front-only review` : `### ${id} — 独立正视图审核（不是整组验收）`,
    en ? 'Inspect the original and candidate images directly. No other angles are required. Do not generate or modify images. Record exact matching landmarks and colors; do not copy scores from the metrics.'
      : '直接读原画与正面候选图，逐区域指出配色和结构标记；本轮不要求其他角度，不得重画或改图，不能照抄本地分数。',
    `Original: \`${file(item.design_image_path)}\` | front: \`${file(item.view_paths.front)}\``,
    ...(stylePath ? [`${en ? 'Brushwork reference only; retain original design and palette' : '仅参考笔触与上色表现，结构和主辅色以原画为准'}: \`${file(stylePath)}\``] : []),
    `Metrics: \`${file(item.metrics_path)}\``, styleInstructions(en),
    en ? `Structure minimum ${item.threshold}: score projection purity separately. Inspect top, middle and bottom at native zoom, including transparent holes, small appendages and missing connectors. For each region give separate source and candidate observations, fidelity (0–100) and counts for every comparable repeated feature, e.g. {"label":"ports","source":3,"candidate":6}. Do not infer hidden counts. A mismatch is not cosmetic. If geometry.upperHoles exists set frontChecks.upperOpenings to intentional, damaged or uncertain.`
      : `正面结构最低 ${item.threshold}，单独评估正交纯度。原尺寸放大上、中、下三段，检查透明破洞、细杆和连接件。每段分别写原图与候选观察、还原度 0–100。可见重复结构必须逐类清点，如 {"label":"发射孔","source":3,"candidate":6}；数量不同不能当成细微色差。不可见部分不猜。若 geometry.upperHoles 存在，frontChecks.upperOpenings 必填 intentional（设计镂空）、damaged（误抠）或 uncertain（不确定）。`,
    `Front geometry: ${JSON.stringify(item.quantMetrics.appearance?.views?.front?.geometry || {})}`,
    `\`${json}\``, '```json', JSON.stringify({signature:item.quantMetrics.signature, styleScores:styleTemplate(['front']),
      frontChecks:{...frontChecksTemplate(),...(item.quantMetrics.appearance?.views?.front?.geometry?.upperHoles ? {upperOpenings:null} : {})},
      viewEvidence:{front:''}, defects:[], repairActions:[]}, null, 2), '```', '```bash',
    `node "${cliScript}" write-views-audit "${normPath}" "${id}" "${json}" --metrics "${file(item.metrics_path)}" --output "${normPath}"`, '```',
  ];
}
