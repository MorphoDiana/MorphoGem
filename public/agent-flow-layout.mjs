export const W = 184, H = 178, DX = W + 52, DY = H + 36;
const model = ['clay','coloring','material'];
const order = ['bom','whole_views','part_design','part_views',...model,'assembly','inspect','final'];
export const editable = r => !!r?.step && !r.step.readOnly && !['inspect','final'].includes(r.stage) && order.includes(r.stage);

// Keep version-level ancestry separate from the compact display graph. In
// particular, a revision must not gain descendants of its sibling versions.
function descendants(start,partId) {
  const reached = new Set([start]);
  for (const row of reached) {
    for (const child of row.children) {
      if (!partId || child.partId === partId || ['assembly','final'].includes(child.stage) ||
          (!child.partId && ['inspect','bom','whole_views'].includes(child.stage))) reached.add(child);
    }
  }
  return [...reached];
}

export function targetParts(start) {
  const parts = new Map();
  if (start.stage === 'bom' || start.stage === 'whole_views') {
    const sourceBoms = start.stage === 'whole_views' ? start.parents.filter(r => r.stage === 'bom') : [];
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

export function layout(rows,chosen,choices) {
  const groups = new Map(), parts = new Set(), present = new Set();
  for (const r of rows) {
    const key = JSON.stringify([r.stage,r.partId]);
    if (!groups.has(key)) groups.set(key,[]);
    groups.get(key).push(r);
    r.group = key;
    if (r.partId) parts.add(r.partId);
    present.add(r.stage);
  }
  const columns = [...new Set([...order,...present])].filter(stage => present.has(stage));
  const lanes = [...parts];
  // Reserve a full lane for global records only if they share a column with parts.
  const localStages = new Set(rows.filter(r => r.partId).map(r => r.stage));
  const mixed = rows.some(r => !r.partId && localStages.has(r.stage));
  if (mixed) lanes.splice(Math.floor(lanes.length/2),0,'');
  const centre = Math.max(0,lanes.length-1)*DY/2;
  const source = {x:0,y:centre};
  const cards = [];
  for (const [key,history] of groups) {
    const {partId,stage} = history[0];
    const x = (columns.indexOf(stage)+1)*DX;
    const y = partId || (mixed && localStages.has(stage)) ? lanes.indexOf(partId)*DY : centre;
    for (const row of history) Object.assign(row,{x,y});
    const current = chosen?.group === key ? chosen : history.find(r => r.id === choices.get(key)) ||
      history.findLast(r => r.step) || history.at(-1);
    cards.push({current,history});
  }
  const branch = new Set(chosen ? [chosen] : []);
  for (const r of branch) for (const parent of r.parents) branch.add(parent);
  const edges = new Map();
  function connect(a,b) {
    if (a.group === b.group) return;
    const key = JSON.stringify([a.group,b.group]);
    const active = branch.has(b);
    if (active || !edges.get(key)?.active) edges.set(key,{a,b,active});
  }
  for (const r of rows) {
    if (r.step && !r.hasParent && r.stage !== 'inspect') connect(source,r);
    for (const parent of r.parents) connect(parent,r);
  }
  return {source,cards,edges:edges.values(),right:columns.length*DX,height:centre*2+H};
}
