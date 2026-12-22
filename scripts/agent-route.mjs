// Version provenance is independent of the compact layout. Never trust a list
// of downstream IDs or a filesystem path supplied by the renderer.
import fs from 'node:fs/promises';
import path from 'node:path';

export const artifactStages = ['bom','whole_views','part_design','part_views'];
export const modelStages = ['clay','coloring','material'];
export const orderedStages = [...artifactStages,...modelStages,'assembly','final'];
export const uuid = /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/;
export const partKey = /^[A-Za-z0-9][A-Za-z0-9_-]{0,79}$/;

export async function readManifest(folder,name) {
  if (typeof name !== 'string' || !/^[\w-][\w.-]{0,110}\.json$/.test(name)) throw Error('Expected a JSON basename in the active draft folder');
  const file = path.join(folder,name);
  const st = await fs.lstat(file);
  if (!st.isFile() || st.nlink !== 1 || st.size > 1024*1024) throw Error('Invalid manifest');
  return JSON.parse((await fs.readFile(file,'utf8')).replace(/^\uFEFF/,''));
}

export async function readReceipt(dir,id) {
  if (typeof id !== 'string' || !uuid.test(id)) throw Error('Invalid checkpoint id');
  const folder = path.join(dir,id);
  if (!(await fs.lstat(folder)).isDirectory()) throw Error('Invalid checkpoint folder');
  const r = await readManifest(folder,'receipt.json');
  if (r.id !== id || !(orderedStages.includes(r.stage) || r.stage === 'lowpoly')) throw Error('Invalid checkpoint receipt');
  return r;
}

export async function listReceipts(dir) {
  const result = [];
  for (const name of await fs.readdir(dir)) {
    if (uuid.test(name)) {
      try { result.push(await readReceipt(dir,name)); } catch { /* Ignore partial or damaged checkpoints. */ }
    }
  }
  return result.sort((a,b)=>String(a.createdAt).localeCompare(String(b.createdAt)));
}

export const parentsOf = r => [...new Set([r.parent,...(r.parents || [])].filter(Boolean))];

// Find the latest real assembly descending from THIS version, then freeze its
// sibling inputs. An earlier revision on a different fork is not a substitute.
export async function resolveRoute(dir,spec,base) {
  const globalSource = ['bom','whole_views'].includes(base.stage);
  if (spec.partId && !globalSource && base.partId !== spec.partId) throw Error('Checkpoint part mismatch');
  spec.partId = base.partId || spec.partId || '';
  spec.partName = base.partName || base.parts?.find(p=>p.id===spec.partId)?.name || '';
  if (base.stage !== spec.sequence[0]) throw Error('Checkpoint stage mismatch / 版本阶段不匹配');
  if (spec.sequence.length === 1 && base.stage !== 'assembly') return;
  const all = await listReceipts(dir);
  const reachable = new Set([base.id]);
  for (let changed = true; changed;) {
    changed = false;
    for (const item of all) {
      // Match the history selector: a new BOM or a revised shared view starts
      // another split. Its parts must not enlarge this version's replay plan.
      if (reachable.has(item.id) || item.stage === 'bom' || (base.stage === 'whole_views' && item.stage === 'whole_views')) continue;
      if (spec.partId && !['assembly','final','whole_views'].includes(item.stage) && item.partId !== spec.partId) continue;
      if (parentsOf(item).some(id=>reachable.has(id))) { reachable.add(item.id); changed=true; }
    }
  }
  const downstream = all.filter(r=>reachable.has(r.id));
  const end = spec.sequence.at(-1);
  if (globalSource && spec.partId && !downstream.some(r=>r.partId===spec.partId)) throw Error('Unknown downstream component');
  if (globalSource && !spec.partId && downstream.some(r=>r.partId && spec.sequence.includes(r.stage))) {
    const ids = [...new Set(downstream.filter(r=>r.partId).map(r=>r.partId))];
    if (ids.length === 1) spec.partId = ids[0];
    else spec.partIds = ids;
  }
  spec.partName ||= downstream.find(r=>r.partId && r.partId===spec.partId)?.partName || '';
  const ordinary = !spec.partId && modelStages.includes(base.stage) && modelStages.includes(end);
  if (!ordinary && !downstream.some(r=>r.stage === end)) throw Error('此版本没有对应下游记录 / No downstream version for that stage');
  if (!ordinary) {
    const used = new Set(downstream.map(r=>r.stage));
    spec.sequence = spec.sequence.filter(stage=>used.has(stage) || (stage === 'coloring' && used.has('clay') && used.has('material') && base.stage !== 'material'));
  }
  const assembly = base.stage === 'assembly' ? base : downstream.findLast(r=>r.stage==='assembly');
  if (spec.sequence.includes('assembly')) {
    if (!assembly?.components?.length) throw Error('Missing recorded assembly inputs');
    spec.components = assembly.components;
    spec.assemblyId = assembly.id;
  }
  if (spec.partIds) {
    const jobs = [];
    for (const stage of spec.sequence.filter(s=>['bom','whole_views'].includes(s))) jobs.push({stage,partId:''});
    for (const partId of spec.partIds) {
      const rows = downstream.filter(r=>r.partId===partId);
      const partName = rows.find(r=>r.partName)?.partName || partId;
      for (const stage of spec.sequence) {
        if (rows.some(r=>r.stage===stage) || (stage==='coloring' && rows.some(r=>r.stage==='clay') && rows.some(r=>r.stage==='material'))) {
          jobs.push({stage,partId,partName});
        }
      }
    }
    for (const stage of spec.sequence.filter(s=>['assembly','final'].includes(s))) jobs.push({stage,partId:''});
    spec.jobs = jobs;
    spec.sequence = jobs.map(j=>j.stage);
  }
  // Let the agent patch a known builder when the starting point itself is a 2D asset.
  if (artifactStages.includes(base.stage)) {
    const prior = downstream.findLast(r=>r.stage==='clay' && (r.partId||'')===spec.partId);
    if (prior) spec.priorBuilder = prior.id;
  }
}

// A completed batch freezes one verified head for every BOM component. The
// master may adjust placement, never substitute a sibling or an older version.
export function verifyJoin(expected, components) {
  const byPart = new Map(components?.map(c => [c.partId,c.id]));
  if (!expected.length || components?.length !== expected.length || byPart.size !== expected.length ||
      expected.some(p => !p.headId || byPart.get(p.partId) !== p.headId)) {
    throw Error('必须一次拼装全部已完成部件 / Assembly requires every current part exactly once');
  }
}

export async function assemblyConfig({draftDir,branch,current,name,load,lineage=[],expected}) {
  const manifest = name ? await readManifest(draftDir,name) : null;
  let parts = manifest?.parts;
  const old = branch?.components;
  if (old && branch.partId) {
    if (manifest) throw Error('单件优化请直接运行 assemble，其他部件及变换已锁定 / Use assemble without a manifest');
    if (!old.some(p=>p.partId===branch.partId)) throw Error('Part not present in assembly');
    parts = old.map(p=>p.partId===branch.partId ? {...p,id:current.id} : p);
  } else if (old && branch.jobs) {
    if (manifest) throw Error('Use assemble without a manifest to preserve existing placements');
    parts = old.map(p=>{
      if (!branch.partIds.includes(p.partId)) return p;
      const replacement = lineage.findLast(r=>r.partId===p.partId && modelStages.includes(r.stage));
      if (!replacement) throw Error(`Missing new component: ${p.partId}`);
      return {...p,id:replacement.id};
    });
  } else if (!parts && old) parts = old;
  if (!Array.isArray(parts) || !parts.length || parts.length>64) throw Error('Expected 1–64 assembly parts');
  const components = [], inputs = [], seen = new Set();
  for (const p of parts) {
    const asset = await load(p.id);
    if (!modelStages.includes(asset.stage) || !asset.partId || seen.has(asset.partId) || (p.partId && p.partId!==asset.partId)) throw Error('Assembly requires unique, verified part models');
    seen.add(asset.partId);
    const position = p.position ?? [0,0,0], rotation = p.rotation ?? [0,0,0], scale = p.scale ?? 1;
    if (![position,rotation].every(v=>Array.isArray(v) && v.length===3 && v.every(n=>Number.isFinite(n) && Math.abs(n)<=10000)) || !Number.isFinite(scale) || scale<=0 || scale>1000) throw Error('Invalid placement');
    const component = {id:asset.id,partId:asset.partId,partName:asset.partName || asset.partId,position,rotation,scale};
    components.push(component);
    inputs.push({...component,fbx:asset.fbxPath});
  }
  if (old && branch.sequence[0]==='assembly' && (old.length!==components.length || old.some(a=>!components.some(b=>b.id===a.id)))) throw Error('Assembly-only refinement must retain source components');
  if (expected) verifyJoin(expected,components);
  return {components,parts:inputs};
}
