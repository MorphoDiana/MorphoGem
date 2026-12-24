export const W = 184, H = 178, DX = W + 52, DY = H + 36;
const model = ['clay','coloring','material'];
const order = ['bom','whole_views','part_design','part_views',...model,'assembly','inspect','final'];
export const editable = r => !!r?.step && !r.step.readOnly && !['inspect','final'].includes(r.stage) && order.includes(r.stage);

// Keep version-level ancestry separate from the compact display graph. In
// particular, a revision must not gain descendants of its sibling versions.
function descendants(start,partId,stopAtViews = start.stage==='whole_views') {
  const reached = new Set([start]);
  for (const row of reached) {
    for (const child of row.children) {
      if (child.stage === 'bom' || (stopAtViews && child.stage==='whole_views')) continue;
      if (!partId || child.partId === partId || ['assembly','final'].includes(child.stage) ||
          (!child.partId && ['inspect','bom','whole_views'].includes(child.stage))) reached.add(child);
    }
  }
  return [...reached];
}

export function targetParts(start) {
  const parts = new Map();
  if (start.stage === 'bom' || start.stage === 'whole_views') {
    const sourceBoms = start.stage === 'whole_views' ? [...ancestors(start)].filter(r => r.stage === 'bom') : [];
    for (const row of [...sourceBoms,...descendants(start)]) {
      if (row.partId) parts.set(row.partId,row.step.partName || parts.get(row.partId) || row.partId);
      if (row.stage === 'bom' || row.stage === 'whole_views') {
        for (const part of row.step.parts || []) if (part.id) parts.set(part.id,part.name);
      }
    }
  }
  return parts;
}

export function rangeFor(start,rows,partId) {
  if (!editable(start)) return [];
  const ordinary = model.includes(start.stage) && rows.every(r => !r.step || r.stage === 'inspect' ||
    (r.step.legacy && r.step.readOnly) || (!r.partId && model.includes(r.stage)));
  if (ordinary) return model.slice(model.indexOf(start.stage));
  const stages = new Set(descendants(start,start.partId || partId).filter(r => editable(r) || r.stage === 'final').map(row => row.stage));
  if (stages.has('clay') && stages.has('material')) stages.add('coloring');
  return order.slice(order.indexOf(start.stage)).filter(stage => stages.has(stage));
}

function ancestors(start) {
  const found = new Set(start ? [start] : []);
  for (const row of found) {
    if (row.stage==='bom') continue;
    for (const parent of row.parents) found.add(parent);
  }
  return found;
}

export const runOf = row => row.step?.createdBy || row.step?.run;
const isBase = row => row.stage==='bom' || row.stage==='whole_views';

export function layout(rows,chosen,choices,parallel) {
  const groups = new Map(), parts = new Set(), present = new Set();
  for (const r of rows) {
    r.group = JSON.stringify([r.stage,r.partId]);
    if (!groups.has(r.group)) groups.set(r.group,[]);
    groups.get(r.group).push(r);
  }
  // Resolve actual checkpoint ancestry before collapsing versions into cards.
  const branch = ancestors(chosen);
  let base = [...branch].find(isBase);
  if (chosen?.stage==='bom' && chosen.id!==parallel?.baseId) {
    const family = new Set(descendants(chosen));
    const newest = rows.find(r=>family.has(r) && r.id===parallel?.baseId) || rows.findLast(r=>family.has(r));
    base = [...ancestors(newest)].find(isBase) || chosen;
  }
  const bom = [...ancestors(base)].find(r=>r.stage==='bom');
  const scope = new Set(base ? descendants(base,null,true) : rows);
  if (bom) scope.add(bom);
  const jobs = base && base.id===parallel?.baseId ? parallel.parts : [];
  const workers = new Map(jobs.map(p=>[p.partId,p]));
  const workerAncestry = new Set();
  for (const job of jobs) {
    const seeds = rows.filter(r => r.partId === job.partId && scope.has(r) && (
      runOf(r) === job.runId ||
      (job.headId && r.id === job.headId) ||
      (job.seedId && r.id === job.seedId)
    ));
    for (const s of seeds) {
      for (const anc of ancestors(s)) {
        if (anc.partId === job.partId && scope.has(anc)) workerAncestry.add(anc);
      }
    }
  }
  const isWorker = r=>workers.has(r.partId) && (runOf(r)===workers.get(r.partId).runId || workerAncestry.has(r));
  const active = jobs.length && [...branch].every(r=>!r.partId || isWorker(r));
  const reachable = new Set(chosen ? descendants(chosen) : []);
  const candidates = rows.filter(r=>{
    if (branch.has(r)) return true;
    if (!scope.has(r)) return false;
    if (base && ['assembly','final'].includes(r.stage) && !reachable.has(r)) return false;
    if (!active || isBase(r)) return true;
    if (r.partId) return isWorker(r);
    const inputs = [...ancestors(r)].filter(a=>a.partId);
    return inputs.length && inputs.every(isWorker);
  });
  // When viewing an assembly/final, its exact recorded inputs outrank any
  // newer sibling revisions. A selected part may also have a downstream join.
  const preferred = new Set(branch);
  if (base && chosen.stage!=='final') {
    const joins = candidates.filter(r=>reachable.has(r) && ['assembly','final'].includes(r.stage));
    const end = joins.findLast(r=>r.stage==='final') || joins.at(-1);
    for (const ancestor of ancestors(end)) preferred.add(ancestor);
  }
  const available = new Set(candidates);
  const preferredByGroup = new Map();
  for (const r of preferred) if (available.has(r) && !preferredByGroup.has(r.group)) preferredByGroup.set(r.group,r);
  const cards = [];
  for (const [key,history] of groups) {
    const versions = history.filter(r=>available.has(r));
    const current = preferredByGroup.get(key) ||
      versions.find(r=>r.id===choices.get(key)) || versions.findLast(r=>r.step) || versions.at(-1) ||
      history.findLast(r=>!(active && workers.has(r.partId)) && (!r.step || r.step.reference || r.step.legacy));
    if (!current) continue;
    cards.push({current,history});
    present.add(current.stage);
    if (current.partId) parts.add(current.partId);
  }
  const progress = [];
  if (active) for (const job of jobs) {
    parts.add(job.partId);
    const matches = candidates.filter(r=>r.partId===job.partId && runOf(r)===job.runId && r.stage!=='inspect');
    const head = matches.find(r=>r.id===job.headId) || matches.at(-1) ||
      candidates.find(r=>r.partId===job.partId && (r.id===job.headId || r.id===job.seedId));
    progress.push({job,head,base});
  }
  const columns = [...new Set([...order,...present])].filter(stage => present.has(stage));
  const declared = active ? jobs.map(p=>p.partId) : (bom?.step.parts || []).map(p=>p.id);
  const lanes = [...new Set([...declared.filter(id=>parts.has(id)),...parts])];
  // Reserve a full lane for global records only if they share a column with parts.
  const localStages = new Set(cards.filter(c => c.current.partId).map(c => c.current.stage));
  const mixed = cards.some(({current:r}) => !r.partId && localStages.has(r.stage));
  if (mixed) lanes.splice(Math.floor(lanes.length/2),0,'');
  const centre = Math.max(0,lanes.length-1)*DY/2;
  const source = {x:0,y:centre};
  for (const {current:{partId,stage},history} of cards) {
    const x = (columns.indexOf(stage)+1)*DX;
    const y = partId || (mixed && localStages.has(stage)) ? lanes.indexOf(partId)*DY : centre;
    for (const row of history) Object.assign(row,{x,y});
  }
  for (const item of progress) item.y = lanes.indexOf(item.job.partId)*DY;
  const visible = new Set(cards.map(c=>c.current));
  const edges = [];
  for (const b of visible) {
    const active = branch.has(b);
    if (b.step && !b.hasParent && b.stage !== 'inspect') edges.push({a:source,b,active});
    for (const a of b.parents) if (visible.has(a)) edges.push({a,b,active});
  }
  const right = Math.max(columns.length*DX,progress.length ? base.x+DX : 0);
  return {source,cards,edges,progress,right,height:centre*2+H};
}
