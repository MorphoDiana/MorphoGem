import {computeViewsSignature, frontSignature, viewsAuditFresh, getViewKeysForNode} from '../public/node-graph.mjs';

// Keep the last evaluated baseline while a new candidate is awaiting review.
// No approval is transferable to a different source, anchor or set of siblings.
export function snapshotRepair(graph, node, keys) {
  const d = node.data;
  if (keys.length !== 1 || !d.views?.[keys[0]]) return;
  const key = keys[0];
  if (key === 'front' && node.type === 'balance_views') {
    if (d.frontAudit?.signature === frontSignature(graph,node)) {
      d.frontBaseline = {views:d.views, frontAudit:d.frontAudit, audit:viewsAuditFresh(node,graph) ? d.viewsAudit : null};
    }
  } else if (viewsAuditFresh(node,graph)) {
    d.repairBaseline = {key, image:d.views[key], audit:d.viewsAudit};
  }
}

function rankFront(a) {
  const {structure,style,color} = a.style;
  return [Number(a.passed), Math.min(structure,style,color), structure + style + color];
}

function rankSet(a,key) {
  const angle = a.style?.angles?.[key];
  const blockers = (a.defects || []).filter(d => d.view === key && d.severity >= .7).length;
  return [Number(a.passed), Number(!a.hasFatalMisalignment), a.score,
    Number(angle?.passed ?? false), -blockers, Math.min(angle?.scores?.structure ?? 0, angle?.color ?? 0, angle?.style ?? 0),
    .55 * (a.quantScore || 0) + .45 * (a.vlmScore || 0)];
}

function worse(candidate, baseline) {
  const i = candidate.findIndex((n,i) => n !== baseline[i]);
  return i >= 0 && candidate[i] < baseline[i];
}

export function restoreBetterFront(graph, node, candidate) {
  const d = node.data, saved = d.frontBaseline;
  delete d.frontBaseline;
  if (!saved || !saved.frontAudit?.style) return false;
  const old = {...node, data:{...d, views:saved.views}};
  if (saved.frontAudit.signature !== frontSignature(graph,old) || !worse(rankFront(candidate),rankFront(saved.frontAudit))) return false;
  // Never discard an older complete set just to save a refused single-frame candidate.
  if (Object.values(saved.views).filter(Boolean).length > 1 || !d.previousViewSet) d.previousViewSet = d.views;
  d.views = saved.views;
  d.frontAudit = saved.frontAudit;
  d.viewsAudit = saved.audit;
  d.lastRejected = {key:'front', reason:'lower_score', evaluatedAt:candidate.evaluatedAt, style:candidate.style};
  return true;
}

export function finishRepair(graph, node, candidate) {
  const d = node.data, saved = d.repairBaseline;
  delete d.repairBaseline;
  if (!saved) return false;
  delete d.lastRejected;
  const {key, image, audit} = saved;
  if (!getViewKeysForNode(node).includes(key)) return false;
  const previous = {...node,data:{...d,views:{...d.views,[key]:image},viewsAudit:audit}};
  if (!viewsAuditFresh(previous,graph) || computeViewsSignature(previous) !== audit.viewsSignature) return false;
  d.lastRepairKey = key;
  if (!worse(rankSet(candidate,key),rankSet(audit,key))) return false;
  d.lastRejected = {key, reason:'lower_score', evaluatedAt:candidate.evaluatedAt, score:candidate.score};
  d.views[key] = image;
  d.viewsAudit = audit;
  return true;
}
