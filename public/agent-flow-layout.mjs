export const W = 184, H = 178, DX = W + 52, DY = H + 36;
const legacyModel = ['clay','coloring','material'];
const model = ['clay','tripo_mesh','coloring','tripo_retexture','material'];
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
  const ordinary = legacyModel.includes(start.stage) && rows.every(r => !r.step || r.stage === 'inspect' ||
    (r.step.legacy && r.step.readOnly) || (!r.partId && legacyModel.includes(r.stage)));
  if (ordinary) return legacyModel.slice(legacyModel.indexOf(start.stage));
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

export function layout(rows,chosen,choices,parallel,activeNodes=[]) {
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
  // Reserve a slot for each live job even before its first checkpoint exists.
  // These slots never participate in version selection or checkpoint ancestry.
  const live = activeNodes.filter(n=>n.stage && n.stage!=='scheduler');
  for (const n of live) {
    present.add(n.stage);
    if (n.partId) parts.add(n.partId);
  }
  const columns = [...new Set([...order,...present])].filter(stage => present.has(stage));
  const declared = active ? jobs.map(p=>p.partId) : (bom?.step.parts || []).map(p=>p.id);
  const lanes = [...new Set([...declared.filter(id=>parts.has(id)),...parts])];
  // Reserve a full lane for global records only if they share a column with parts.
  const positions = [...cards.map(c=>c.current),...live];
  const localStages = new Set(positions.filter(r=>r.partId).map(r=>r.stage));
  const mixed = positions.some(r=>!r.partId && localStages.has(r.stage));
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
  let right = Math.max(columns.length*DX,progress.length ? base.x+DX : 0);
  const visibleById = new Map(cards.map(({current:r})=>[r.id,r]));
  const working = live.map(node=>{
    const {partId='',stage,headId,sourceId}=node;
    const head=visibleById.get(headId);
    if (head && head.partId===partId && head.stage===stage) return {node,head};
    const y=partId || (mixed && localStages.has(stage)) ? lanes.indexOf(partId)*DY : centre;
    let x=(columns.indexOf(stage)+1)*DX;
    // A retry or a pinned historical version may already occupy this slot.
    if (cards.some(({current:r})=>r.x===x && r.y===y)) x=columns.length*DX+DX;
    right=Math.max(right,x);
    return {node,origin:visibleById.get(sourceId),pos:{id:'job:'+node.runId,x,y}};
  });
  return {source,cards,edges,progress,working,right,height:centre*2+H};
}

const MAX_INFERRED_STEP_MS = 2 * 3600 * 1000;

function parseTimeMs(val) {
  if (typeof val === 'number' && Number.isFinite(val)) return val;
  if (typeof val === 'string' && val) {
    const ms = Date.parse(val);
    if (Number.isFinite(ms)) return ms;
  }
  return null;
}

export function formatDuration(ms) {
  if (!Number.isFinite(ms) || ms < 0) return '';
  if (ms < 1000) return ms === 0 ? '0s' : '<1s';
  const totalSec = Math.floor(ms / 1000);
  const h = Math.floor(totalSec / 3600);
  const m = Math.floor((totalSec % 3600) / 60);
  const s = totalSec % 60;
  const pad = n => String(n).padStart(2, '0');
  if (h > 0) return `${h}h ${pad(m)}m ${pad(s)}s`;
  if (m > 0) return `${m}m ${pad(s)}s`;
  return `${s}s`;
}

export function computeTraceTimings(rows, parallel, {running = false, startedAt = null, activeNodes = null, nowMs = Date.now(), inferDurations = true} = {}) {
  const stepMs = new Map();
  const groupMs = new Map();
  const dated = [];
  for (const r of rows || []) {
    if (!r?.step || r.step.reference || r.step.legacy) continue;
    const t = parseTimeMs(r.step.createdAt);
    dated.push({r, t, run: runOf(r) || '', partId: r.partId || ''});
  }
  dated.sort((a, b) => ((a.t ?? 0) - (b.t ?? 0)));
  const prevByScope = new Map();
  for (const item of dated) {
    const {r, t, run, partId} = item;
    let dur = (typeof r.step.durationMs === 'number' && Number.isFinite(r.step.durationMs) && r.step.durationMs >= 0)
      ? r.step.durationMs
      : null;
    const scopeKey = `${run}\0${partId}`;
    if (inferDurations && dur === null && t !== null) {
      let prevT = prevByScope.get(scopeKey) ?? null;
      if (prevT === null && Array.isArray(r.parents)) {
        for (const p of r.parents) {
          const pt = parseTimeMs(p?.step?.createdAt);
          if (pt !== null && pt <= t && (prevT === null || pt > prevT)) prevT = pt;
        }
      }
      if (prevT !== null) {
        const delta = t - prevT;
        if (delta > 0 && delta <= MAX_INFERRED_STEP_MS) dur = delta;
      }
    }
    if (t !== null) prevByScope.set(scopeKey, t);
    if (dur !== null) {
      stepMs.set(r.id, dur);
      const gk = r.group || JSON.stringify([r.stage, r.partId || '']);
      groupMs.set(gk, (groupMs.get(gk) || 0) + dur);
    }
  }

  const branches = new Map();
  const ensureBranch = (key, partName = '') => {
    let b = branches.get(key);
    if (!b) {
      b = {
        partId: key === '__main__' ? '' : key,
        partName: partName || (key === '__main__' ? '' : key),
        completedMs: 0,
        lastStepMs: null,
        status: 'idle',
        startedAtMs: null,
        finishedAtMs: null,
        stageSinceMs: null,
        activeStage: '',
        activeRole: '',
        headId: '',
      };
      branches.set(key, b);
    } else if (partName && (!b.partName || b.partName === b.partId)) {
      b.partName = partName;
    }
    return b;
  };

  for (const item of dated) {
    const key = item.partId || '__main__';
    const b = ensureBranch(key, item.r.step?.partName || item.partId);
    const d = stepMs.get(item.r.id);
    if (d != null) b.completedMs += d;
    if (item.t !== null && (b.lastStepMs === null || item.t > b.lastStepMs)) b.lastStepMs = item.t;
  }

  const runStartMs = running ? parseTimeMs(startedAt) : null;
  const liveMap = new Map();
  if (running && Array.isArray(activeNodes)) {
    for (const n of activeNodes) {
      if (!n || typeof n !== 'object') continue;
      liveMap.set(n.partId || '__main__', n);
    }
  }

  const jobs = Array.isArray(parallel?.parts) ? parallel.parts : [];
  for (const job of jobs) {
    if (!running && (job.status==='running' || job.status==='queued')) continue;
    const key = job.partId || '__main__';
    const b = ensureBranch(key, job.partName || job.partId);
    b.status = job.status || b.status;
    b.headId = job.headId || b.headId;
    const jStart = parseTimeMs(job.startedAt);
    const jDone = parseTimeMs(job.finishedAt);
    const jStageStart = parseTimeMs(job.stageStartedAt);
    if (jStart !== null) b.startedAtMs = jStart;
    if (jDone !== null) b.finishedAtMs = jDone;
    if (job.activeStage) b.activeStage = job.activeStage;
    if (job.activeRole) b.activeRole = job.activeRole;
    if (jStageStart !== null) b.stageSinceMs = jStageStart;
    if (jStart !== null && jDone !== null && jDone >= jStart) {
      b.completedMs = Math.max(b.completedMs, jDone - jStart);
    }
    if (job.status === 'running') {
      if (b.stageSinceMs === null) b.stageSinceMs = b.lastStepMs ?? b.startedAtMs ?? runStartMs;
      if (b.startedAtMs === null) b.startedAtMs = runStartMs ?? b.lastStepMs;
    }
  }

  for (const [key, node] of liveMap) {
    const b = ensureBranch(key, node.partName || node.partId || '');
    b.status = 'running';
    b.headId = node.headId || b.headId;
    if (node.stage) b.activeStage = node.stage;
    if (node.role) b.activeRole = node.role;
    const ns = parseTimeMs(node.startedAt);
    const bs = parseTimeMs(node.branchStartedAt);
    if (ns !== null) b.stageSinceMs = ns;
    if (bs !== null && b.startedAtMs === null) b.startedAtMs = bs;
    if (b.stageSinceMs === null) b.stageSinceMs = b.startedAtMs ?? runStartMs ?? nowMs;
  }

  if (running && !jobs.length && !liveMap.size) {
    const main = ensureBranch('__main__');
    main.status = 'running';
    if (main.startedAtMs === null) main.startedAtMs = runStartMs ?? main.lastStepMs ?? nowMs;
    if (main.stageSinceMs === null) main.stageSinceMs = main.lastStepMs ?? main.startedAtMs;
  }

  const activeList = [];
  for (const b of branches.values()) {
    if (b.status !== 'running') continue;
    activeList.push({
      partId: b.partId,
      partName: b.partName,
      stage: b.activeStage,
      role: b.activeRole,
      startedAtMs: b.startedAtMs,
      stageSinceMs: b.stageSinceMs,
      completedMs: b.completedMs,
      headId: b.headId,
    });
  }

  return {stepMs, groupMs, branches, activeList, runStartMs};
}
