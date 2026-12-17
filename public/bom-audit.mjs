// Browser/CLI shared BOM gate. Boxes are projections, not solid geometry or masks.
const views = ['front', 'left', 'right', 'back', 'top', 'bottom', 'side'];
const record = v => v !== null && typeof v === 'object' && !Array.isArray(v);
const text = v => typeof v === 'string' ? v.trim().replace(/\s+/g, ' ').toLowerCase() : '';
const unit = v => Number.isFinite(v) && v >= 0 && v <= 1;
const validBox = b => Array.isArray(b) && b.length === 4 && b.every(unit) && b[0] < b[2] && b[1] < b[3];

function iou(a, b) {
  const w = Math.max(0, Math.min(a[2], b[2]) - Math.max(a[0], b[0]));
  const h = Math.max(0, Math.min(a[3], b[3]) - Math.max(a[1], b[1]));
  const area = box => (box[2] - box[0]) * (box[3] - box[1]);
  return w * h / (area(a) + area(b) - w * h);
}

function compareParts(a, b, errors, warnings) {
  const common = Object.keys(a.boxes).filter(k => b.boxes[k]);
  const sameName = a.name && a.name === b.name;
  const sameMount = a.mount && a.mount === b.mount;
  const pair = `${a.id} / ${b.id}`;
  if (!common.length) {
    if (sameName && sameMount) warnings.push(`${pair}: same name and mountBase; no shared projection to verify placement`);
    return;
  }
  // A single different projection can resolve a front/back or stacked pair.
  if (!common.every(k => iou(a.boxes[k], b.boxes[k]) >= 0.98)) return;
  const where = common.join(', ');
  if (sameName && sameMount) errors.push(`${pair}: duplicate part name, mountBase and placement (${where})`);
  else if (sameName || sameMount || common.length >= 2) {
    warnings.push(`${pair}: possible placement conflict (${where}); verify distinct layers or sockets`);
  }
}

function checkProjection(view, boxes, evidence, errors, warnings) {
  // Empty bands can be intentional (floating accessories, occlusions, open frames).
  for (const axis of [0, 1]) {
    const ordered = [...boxes].sort((a, b) => a[axis] - b[axis]);
    let end = ordered[0]?.[axis + 2];
    for (const box of ordered.slice(1)) {
      if (box[axis] - end > 0.12) {
        warnings.push(`${view}: assembly gap along ${axis ? 'y' : 'x'} (${end}..${box[axis]}); check missing connectors`);
        break;
      }
      end = Math.max(end, box[axis + 2]);
    }
  }
  if (evidence === undefined) return;
  const points = evidence?.visiblePoints;
  if (!Array.isArray(points) || !points.length) {
    errors.push(`${view}: expected non-empty visiblePoints evidence`);
    return;
  }
  for (const [i, p] of points.entries()) {
    if (!Array.isArray(p) || p.length !== 2 || !unit(p[0]) || !unit(p[1])) {
      errors.push(`${view}: invalid visiblePoints[${i}], expected normalized [x,y]`);
    } else if (!boxes.some(([l, t, r, b]) => l <= p[0] && p[0] <= r && t <= p[1] && p[1] <= b)) {
      errors.push(`${view}: visible coverage gap at visiblePoints[${i}] (${p.join(', ')})`);
    }
  }
}

/** Audit normalized auto_split entries. Optional evidence is independent foreground
 * sampling: {source: {visiblePoints: [[x,y]]}, guide: {front: {visiblePoints: ...}}}.
 * Without evidence there is no claim about completeness beyond the supplied boxes.
 */
export function auditBomParts(parts, {source, guide} = {}) {
  const errors = [], warnings = [], entries = [];
  const ids = new Set();
  if (!Array.isArray(parts) || !parts.length) errors.push('BOM is empty; expected at least one part');
  for (const [i, part] of (Array.isArray(parts) ? parts : []).entries()) {
    const label = `bomParts[${i}]`;
    if (!record(part)) {
      errors.push(`${label}: invalid part`);
      continue;
    }
    const id = part.partId;
    if (typeof id !== 'string' || !/^[A-Za-z0-9_-]+$/.test(id)) errors.push(`${label}: invalid partId`);
    else if (ids.has(id)) errors.push(`${label}: duplicate partId ${id}`);
    else ids.add(id);
    const name = text(part.partName), mount = text(part.mountBase);
    if (!name) errors.push(`${label}: invalid partName`);
    if (part.surfaceType != null && !['general', 'hard_surface', 'organic'].includes(part.surfaceType)) errors.push(`${label}: invalid surfaceType`);
    if (part.viewCount != null && ![4, 6].includes(part.viewCount)) errors.push(`${label}: invalid viewCount`);
    if (part.symmetryX != null && typeof part.symmetryX !== 'boolean') errors.push(`${label}: invalid symmetryX`);
    if (!mount) warnings.push(`${label}: missing mountBase; verify assembly placement`);
    const boxes = {};
    if (part.sourceBbox != null) {
      if (validBox(part.sourceBbox)) boxes.source = part.sourceBbox;
      else errors.push(`${label}: invalid sourceBbox`);
    }
    if (part.guideBboxes != null) {
      if (!record(part.guideBboxes)) errors.push(`${label}: invalid guideBboxes`);
      else for (const [key, box] of Object.entries(part.guideBboxes)) {
        if (!views.includes(key) || !validBox(box)) errors.push(`${label}: invalid guideBboxes.${key}`);
        else boxes[key] = box;
      }
    }
    if (!Object.keys(boxes).length) warnings.push(`${label}: no bounding boxes; spatial coverage unknown`);
    const entry = {id: typeof id === 'string' ? id : label, name, mount, boxes};
    for (const other of entries) compareParts(other, entry, errors, warnings);
    entries.push(entry);
  }
  if (guide !== undefined && (!record(guide) || !Object.keys(guide).length || Object.keys(guide).some(k => !views.includes(k)))) {
    errors.push('Invalid guide coverage evidence; expected one or more named views');
  }
  for (const view of ['source', ...views]) {
    const boxes = entries.map(e => e.boxes[view]).filter(Boolean);
    checkProjection(view, boxes, view === 'source' ? source : guide?.[view], errors, warnings);
  }
  return {passed: errors.length === 0, errors, warnings};
}
