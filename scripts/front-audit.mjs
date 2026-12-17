import fs from 'node:fs/promises';
import path from 'node:path';
import {createHash} from 'node:crypto';
import {atomicWrite} from '../server-blender.mjs';
import {packProject, unpackProject} from '../public/mgem-project.mjs';
import {restoreBetterFront, snapshotRepair} from './repair-history.mjs';
import {viewBatch} from '../public/style-prompts.mjs';
import {frontPhase, frontSignature, getNode, getViewKeysForNode, nodeInputStamp, auditReferenceNode} from '../public/node-graph.mjs';
import {angleEvidence} from '../public/audit-policy.mjs';
import {evaluateStyle, STYLE_FLOOR} from '../public/style-policy.mjs';
import {verifyFrontStructure} from '../public/front-policy.mjs';

function frontTarget(node) {
  return Math.max(STYLE_FLOOR, Math.min(98, Number(node.params.viewsThreshold) || STYLE_FLOOR));
}
import {commitProject, measureStyle} from './audit-artifacts.mjs';

const reviewId = (graph, node) => createHash('sha256').update(frontSignature(graph, node)).digest('hex');

export async function prepareFront(graph, node, reference, views, dir) {
  const file = path.join(dir, `${node.id}_front_metrics.json`);
  const appearance = await measureStyle(reference, views, path.join(dir, `${node.id}_front_style.json`));
  const metrics = {ok:true, frontOnly:true, part_id:node.id, signature:reviewId(graph, node), appearance};
  await atomicWrite(file, JSON.stringify(metrics));
  return {ok:true, frontOnly:true, viewsNodeId:node.id, nodeType:node.type, viewKeys:['front'],
    threshold:frontTarget(node), design_image_path:reference, view_paths:views, metrics_path:file, quantMetrics:metrics};
}

export async function writeFront(src, dest, nodeId, payload, metrics) {
  const original = await fs.readFile(src);
  const {project, files} = await unpackProject(original);
  const graph = project.nodeGraph;
  const node = getNode(graph, nodeId);
  if (node?.type !== 'balance_views' || !node.params.enableViewsAudit || metrics.part_id !== nodeId ||
      !files.has(node.data.views?.front?.path) || !files.has(auditReferenceNode(graph,node)?.data?.image?.path) ||
      !metrics.appearance?.profile || metrics.signature !== reviewId(graph, node) || payload.signature !== metrics.signature) {
    throw Error('Stale front or reference / 原画或正面已更新，请重新准备正面审核');
  }
  const rawStyle = evaluateStyle(['front'], payload.styleScores, metrics.appearance, {frontOnly:true});
  const evidence = angleEvidence(['front'], payload.viewEvidence).front;
  const issues = Array.isArray(payload.defects) ? payload.defects : [];
  const threshold = frontTarget(node);
  const {style,checks,rawStructure} = verifyFrontStructure({checks:payload.frontChecks, evidence, defects:issues, threshold,
    geometry:metrics.appearance.views.front.geometry,style:rawStyle});
  const blank = metrics.appearance.views.front.profile?.foregroundFraction === 0;
  if (blank) issues.unshift({code:'EMPTY_OR_BLANK_VIEW', severity:1, view:'front'});
  const passed = style.passed && !payload.hasFatalMisalignment && !issues.some(d => !Number.isFinite(d?.severity) || d.severity >= 0.7);
  const frontAudit = {version:2,signature:frontSignature(graph,node), passed, style, evidence, checks, rawStructure, structureThreshold:threshold,
    profile:metrics.appearance.profile, measured:metrics.appearance.views.front,
    defects:[...style.failures, ...issues].slice(0, 12),
    repairActions:(Array.isArray(payload.repairActions) ? payload.repairActions : []).slice(0,8).map(v => String(v).slice(0,400)),
    evaluatedAt:new Date().toISOString()};
  node.data.frontAudit = frontAudit;
  node.data.confirmed = false;
  node.data.viewsAudit = null;
  const restored = restoreBetterFront(graph,node,frontAudit);
  const complete = getViewKeysForNode(node).every(k => node.data.views[k]?.sha256);
  if (complete) node.data.completedStamp = nodeInputStamp(graph, nodeId);
  const packed = await packProject(project, files);
  await commitProject(src, dest, original, Buffer.from(packed.bytes));
  return {ok:true, viewsNodeId:node.id, frontOnly:true, restored, frontAudit:node.data.frontAudit,
    next:!node.data.frontAudit.passed ? 'repair_front' : complete ? 'audit_views' : 'generate_remaining'};
}

export function guardViewWrite(graph, node, item) {
  const phase = frontPhase(graph, node);
  const keys = Object.keys(item.views ?? {}).filter(k => item.views[k]);
  if (node.data.repairBaseline && process.env.MORPHOGEM_IMAGE_DISPATCH) throw Error('Review the pending repair first / 请先审核本轮候选');
  if (phase === 'off') {
    if (node.type === 'part_views') {
      const batch = viewBatch(graph,node);
      if (batch.repairing && (keys.length !== 1 || keys[0] !== batch.generate[0])) {
        throw Error(`Repair only / 本轮仅允许返修: ${batch.generate.join(', ') || '请先人工复核'}`);
      }
      snapshotRepair(graph,node,keys);
    }
    return;
  }
  if (!keys.length || keys.some(k => !getViewKeysForNode(node).includes(k))) throw Error('Invalid view keys / 视角与节点不匹配');
  if (keys.includes('front')) {
    if (keys.length !== 1) throw Error('Submit front alone before other angles / 请先单独提交正面');
    if (phase === 'locked' && (item.replaceFront !== true || process.env.MORPHOGEM_IMAGE_DISPATCH)) {
      throw Error('Approved front is locked / 正面已锁定，主动重做须单独提交 replaceFront:true');
    }
    snapshotRepair(graph,node,keys);
    delete node.data.repairBaseline;
    delete node.data.lastRepairKey;
    // Keep one complete previous set for recovery, but never mix batches.
    if (node.data.views.front && Object.values(node.data.views).filter(Boolean).length > 1) {
      node.data.previousViewSet = node.data.views;
    }
    node.data.frontAudit = null;
    node.data.views = {};
    node.data.completedStamp = '';
  } else if (phase !== 'locked' || item.frontSha256 !== node.data.views.front.sha256) {
    throw Error('Missing or stale approved front / 正面未通过或 frontSha256 已过期，不能写入其他视角');
  } else {
    const batch = viewBatch(graph,node);
    if (batch.repairing && (keys.length !== 1 || keys[0] !== batch.generate[0])) {
      throw Error(`Repair only / 本轮仅允许返修: ${batch.generate.join(', ') || '请先人工复核'}`);
    }
    snapshotRepair(graph,node,keys);
  }
}
