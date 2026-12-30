// Version provenance is independent of the compact layout. Never trust a list
// of downstream IDs or a filesystem path supplied by the renderer.
import {digest,guard} from './master-schema.mjs';
import {modelSettings} from '../public/agent-model-settings.mjs';
import fs from 'node:fs/promises';
import path from 'node:path';
import {artifactCheckpoint, isRolledBackCheckpoint, readRolledBackSet, validateArtifactMetadata, normalizePlacementScale} from './agent-artifacts.mjs';
export {isRolledBackCheckpoint, readRolledBackSet};

export const artifactStages = ['bom','whole_views','part_design','part_views'];
export const modelStages = ['clay','coloring','material'];
export const tripoStages = ['tripo_mesh','tripo_retexture'];
export const allMeshStages = [...modelStages,...tripoStages];
export const orderedStages = [...artifactStages,...allMeshStages,'assembly','final'];

// Only submissions consume the Tripo counter. Status, selection and polling do not.
export function tripoSteps(stage,settings={}) {
  if (!tripoStages.includes(stage)) return [];
  const {tripoQuality,tripoSmartUv}=modelSettings(settings);
  const hard=stage==='tripo_retexture';
  return [hard?'upload_model':'generate',...(tripoSmartUv?['smart_uv']:[]),
    ...(hard || tripoQuality==='smart' || tripoSmartUv ? ['retexture'] : []),'export'];
}

// Mirror lineage must follow only the prerequisites of the selected mesh branch.
function meshSequence(stage) {
  if (stage === 'tripo_mesh') return ['tripo_mesh'];
  if (stage === 'tripo_retexture') return ['clay','tripo_retexture'];
  return modelStages;
}

export function partStageSequence(part, settings = {}) {
  if (settings.deliveryMode==='assembled_clay') return ['part_design','part_views','clay'];
  const end = settings?.localModelingOnly === true ? 'material'
    : part?.surfaceType === 'organic' ? 'tripo_mesh'
    : part?.surfaceType === 'hard_surface' && settings?.hardSurfaceColoring !== 'blender'
      ? 'tripo_retexture' : 'material';
  return ['part_design','part_views',...meshSequence(end)];
}
export const MAX_LINEAGE_NODES = 256;
export const MAX_TOTAL_LINEAGE_NODES = MAX_LINEAGE_NODES * 64;
export const uuid = /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/;
export const partKey = /^[A-Za-z0-9][A-Za-z0-9_-]{0,79}$/;

export async function readManifest(folder,name) {
  if (typeof name !== 'string' || !/^[\w-][\w.-]{0,110}\.json$/.test(name)) throw Error('Expected a JSON basename in the active draft folder');
  const file = path.join(folder,name);
  const st = await fs.lstat(file);
  if (!st.isFile() || st.nlink !== 1 || st.size > 1024*1024) throw Error('Invalid manifest');
  return JSON.parse((await fs.readFile(file,'utf8')).replace(/^\uFEFF/,''));
}

export async function readReceipt(dir,id,{skipRolledBackCheck = false} = {}) {
  if (typeof id !== 'string' || !uuid.test(id)) throw Error('Invalid checkpoint id');
  if (!skipRolledBackCheck && await isRolledBackCheckpoint(dir, id)) throw Error('Checkpoint was rolled back');
  const folder = path.join(dir,id);
  if (!(await fs.lstat(folder)).isDirectory()) throw Error('Invalid checkpoint folder');
  const r = await readManifest(folder,'receipt.json').catch(error=>{
    if (!(error instanceof SyntaxError)) throw error;
    throw Object.assign(Error('Invalid checkpoint receipt',{cause:error}),{code:'ARTIFACT_CORRUPT'});
  });
  if (r?.id !== id || !(orderedStages.includes(r.stage) || r.stage === 'lowpoly')) {
    throw Object.assign(Error('Invalid checkpoint receipt'),{code:'ARTIFACT_CORRUPT'});
  }
  return r;
}

export const safeCreatedAt = r => (r && typeof r.createdAt === 'string') ? r.createdAt : '';

export async function listReceipts(dir) {
  const result = [];
  const names = await fs.readdir(dir);
  const rolledBack = await readRolledBackSet(dir, names).catch(() => null);
  for (const name of names) {
    if (uuid.test(name)) {
      if (rolledBack ? rolledBack.has(name) : await isRolledBackCheckpoint(dir, name)) continue;
      try { result.push(await readReceipt(dir,name,{skipRolledBackCheck: Boolean(rolledBack)})); } catch { /* Ignore partial or damaged checkpoints. */ }
    }
  }
  return result.sort((a,b)=>safeCreatedAt(a).localeCompare(safeCreatedAt(b)));
}

export const parentsOf = r => [...new Set([r.parent,...(r.parents || [])].filter(Boolean))];

const hasArtifactCrypto = rec => Boolean(
  rec && (Object.hasOwn(rec, 'sha256') || Object.hasOwn(rec, 'parentHashes') ||
    Object.hasOwn(rec, 'fingerprint') || Object.hasOwn(rec, 'resources'))
);

// Ledger bindings are task-local. A physical receipt and its parent edges never
// move when another plan is allowed to use the same head.
export const bindingKey=(part,stage)=>(part || 'root')+':'+stage;
const valid=ok=>guard(ok,'LINEAGE_INVALID');
const getPart=(s,id)=>s.bom?.parts.find(p=>p.id===id);
export function boundHead(s,part,stage) {
  const id=s.bindings[bindingKey(part,stage)];
  if (!id) return;
  const h=s.heads[id];
  valid(h?.id===id && h.stage===stage && (h.partId||null)===(part||null));
  return h;
}

function dependencies(s,part,stage) {
  const p=getPart(s,part);
  const route=s.plan.routes[part], index=route?.indexOf(stage);
  const refs=[];
  function requireHead(id,k) {
    const h=boundHead(s,id,k);
    valid(h?.passed && !h.hardVeto && s.audits[h.id]==='passed');
    refs.push([id,k,h.id,h.digest,s.auditRefs?.[h.id]??null]);
  }
  if (stage==='assembly' || stage==='final') {
    if (stage==='final' && s.plan.partIds.length>1) requireHead(null,'assembly');
    else for (const id of [...s.plan.partIds].sort()) requireHead(id,s.plan.routes[id].at(-1));
  } else if (stage!=='whole_views') {
    valid(p?.surfaceType && index>=0 && s.plan.partIds.includes(part) &&
      partStageSequence(p,s.settings).includes(stage));
    if (index) requireHead(part,route[index-1]);
    else if (s.plan.wholeViews==='required') requireHead(null,'whole_views');
    if (p.mirrorOf) requireHead(p.mirrorOf,stage);
    else if (allMeshStages.includes(stage) && route[index-1]!=='part_views') requireHead(part,'part_views');
  } else valid(s.plan.wholeViews==='required');
  return refs;
}

// The builder receives the description in preference to the display name.
// Do not include placement in local coordinates, or a downstream paint mode
// in the clay recipe. Unknown model settings are compared conservatively.
export function bindingProof(s,h,origin=s.activeBomId) {
  return computeBindingProof(s,h,origin,true);
}

function computeBindingProof(s,h,origin,bindWholePlacements) {
  const {stage,partId:part=null}=h, p=getPart(s,part);
  const {hardSurfaceColoring,concurrency,maxIterations,parts,lowPoly,automatic,lowFaces,
    clayThreshold,coloringThreshold,materialThreshold,...model}=s.settings;
  const geometry=x=>[x.id,x.description || x.name,x.dimensions??null,x.size??null,x.relativeSize??null,
    x.mountBase??null,x.mirrorOf??null,x.mirrorOf?x.mirrorAxis??'x':null];
  const layout=s.bom.parts.map(geometry).sort(([a],[b])=>a.localeCompare(b));
  const interfaces=layout.filter(([id,,,,,mount])=>id!==part && (mount===part || id===p?.mountBase));
  const placed=stage==='assembly'||stage==='final'||stage==='whole_views' && bindWholePlacements;
  // Reading an additional advisory skill on a repair turn does not change
  // the recipe of already verified parents. Never rewrite their signed proof.
  const pin=s.bindingSkills?.[h.id];
  const skills=pin && pin.forVersions===digest(s.skillVersions??[])?pin.versions:s.skillVersions??[];
  const semanticDigest=digest([s.semanticDigest,s.bom.dimensions??null,s.bom.summary??'',stage,
    p?[geometry(p),interfaces]:layout,
    placed?layout.map(([id])=>getPart(s,id).placement??null):null,
    allMeshStages.includes(stage)?[p.surfaceType,model,['clay','tripo_mesh'].includes(stage)?null:hardSurfaceColoring??'tripo']:null,
    s.strategies[bindingKey(part,stage)]??'',skills,s.proportionStamp??'keep']);
  const refs=dependencies(s,part,stage);
  const source=refs.find(([id,k])=>id===part || k==='whole_views');
  if (source && part) origin=s.bindingProofs?.[source[2]]?.origin??origin;
  return {origin,baseHash:s.heads[origin]?.digest??null,semanticDigest,refs,
    dependencyDigest:digest([s.projectId,s.workspaceKey,s.inputVersion,s.inputDigest,semanticDigest,
      h.id,h.digest,refs,s.auditRefs?.[h.id]??null])};
}

export function assertBindingProof(s,h) {
  const proof=s.bindingProofs?.[h.id];
  valid(proof?.baseHash && s.heads[proof.origin]?.stage==='bom');
  const recorded=digest(proof);
  // Pre-placement whole views remain readable against their original signed
  // BOM. They cannot be rebound to a different layout on a later revision.
  valid(recorded===digest(bindingProof(s,h,proof.origin)) ||
    (h.stage==='whole_views' && proof.origin===s.activeBomId &&
      recorded===digest(computeBindingProof(s,h,proof.origin,false))));
  return proof;
}

// A clay draft can fail local scoring before either a proof or a blind audit
// exists. Only its original production job and approved views can identify it.
// This check is for read-only evidence. It never creates a production binding.
export function assertLocalClaySource(s,h,r) {
  valid(h.stage==='clay' && h.hardVeto && !h.passed && !h.needsReview && !h.pendingStages?.length &&
    s.audits[h.id]==='failed' && !s.auditRefs?.[h.id] && !s.bindingProofs?.[h.id] &&
    boundHead(s,h.partId,h.stage)?.id===h.id && r.id===h.id && r.stage===h.stage &&
    r.partId===h.partId && !r.mirroredFrom && h.digest===digest(r));
  const parent=boundHead(s,h.partId,'part_views');
  valid(parent?.passed && !parent.hardVeto && s.audits[parent.id]==='passed' &&
    parent.id===r.parent && parent.id===r.viewId);
  assertBindingProof(s,parent);
  // Switching the runtime rotates the lease. A closed job remains evidence
  // for the same inputs, but must still belong to its own original operation.
  valid(Object.values(s.operations).some(op=>
    (op.epoch===s.epoch || (op.epoch<s.epoch && op.closed && op.headIds?.includes(h.id) &&
      s.inputDigest===s.observedDigest)) &&
    op.jobs?.some(j=>j.epoch===op.epoch && j.jobId===r.createdBy && j.headId===h.id &&
      j.kind==='produce' && j.status==='failed' && ['QUALITY_FAILED','NO_PROGRESS'].includes(j.errorCode) &&
      j.stage===h.stage && j.partId===h.partId && j.sourceId===r.parent)));
}

export async function resolveEffectiveBom(ctx,headId) {
  const {state:s,dir}=ctx;
  if (!s) {
    const base=ctx.base??await readReceipt(dir,headId);
    if (headId) valid(base.id===headId);
    if (['bom','whole_views'].includes(base.stage)) return resolveUpstreamBomForRoute(dir,base);
    const {findSingleLineageBom}=await import('./agent-quality.mjs');
    const lineage=await findSingleLineageBom(dir,base,{excludeId:base.mirroredFrom});
    valid(lineage.ok);
    return lineage.bom;
  }
  valid(s.bom?.id===s.activeBomId && s.inputVersion && s.workspaceKey===path.basename(dir));
  const active=await artifactCheckpoint(dir,s.activeBomId);
  valid(active.sha256===s.bom.sha256 && digest(active.parts)===digest(s.bom.parts));
  let original=active;
  if (headId && headId!==active.id) {
    const h=s.heads[headId];
    valid(h && boundHead(s,h.partId,h.stage)?.id===h.id);
    const proof=assertBindingProof(s,h);
    if (proof.origin!==active.id) original=await artifactCheckpoint(dir,proof.origin);
    valid(original.stage==='bom' && original.sha256===proof.baseHash);
  }
  return {...active,originalId:original.id,verified:true,sourceHash:original.sha256,readOnly:active.parts.some(p=>!p.surfaceType)};
}

export async function resolveActiveBinding(ctx,partId,stage) {
  const {state:s,dir}=ctx;
  const h=stage==='bom'?s.heads[s.activeBomId]:boundHead(s,partId,stage);
  valid(h && !h.hardVeto && !h.pendingStages?.length && !h.needsReview);
  const cache=ctx.cache??new Map();
  const key=digest([s.projectId,s.taskId,s.inputVersion,s.planId,s.activeBomId,s.epoch,s.revision,h.id,!!ctx.allowMissing]);
  if (cache.has(key)) return cache.get(key);
  const bom=await resolveEffectiveBom(ctx,h.id);
  if (stage!=='bom') {
    for (const [part,k] of assertBindingProof(s,h).refs) {
      valid((await resolveActiveBinding({...ctx,cache},part,k)).production);
    }
  }
  const read=ctx.read??(await import('../server/server-blender-agent.mjs')).readBoundCheckpoint;
  const {a,r,q,gate}=await read(s,h,{dir,allowMissing:!!ctx.allowMissing});
  const production=!bom.readOnly && h.passed && q.passed && (stage==='bom'||s.audits[h.id]==='passed');
  const result={head:h,asset:a,receipt:r,bom,gate,quality:q,viewable:true,
    auditOnly:!!q.missingAudit && !q.hardVeto,production};
  if (!ctx.allowMissing) valid(production);
  cache.set(key,result);
  return result;
}

export async function resolveEffectiveViews(ctx,partId,stage) {
  const {dir,state:s}=ctx;
  if (s) {
    const read=(part,k)=>resolveActiveBinding(ctx,part,k);
    const mirror=getPart(s,partId)?.mirrorOf, source=mirror || partId;
    const whole=s.plan.wholeViews==='required'?(await read(null,'whole_views')).asset:null;
    if (!partId || stage==='part_design') return {whole};
    const design=(await read(source,'part_design')).asset;
    // A vetoed sheet can guide a repair, but cannot be a production dependency of itself.
    if (stage==='part_views' && !boundHead(s,source,'part_views')?.passed) return {whole,design};
    const views=(await read(source,'part_views')).asset;
    const mesh=allMeshStages.includes(stage) && boundHead(s,partId,stage);
    if (mesh?.passed) await read(partId,stage);
    return {whole,design,views};
  }
  // Explicit historical selection. Follow only the selected branch, including
  // same-part clay revisions. No lookup by creation time or display name.
  let cursor=ctx.base;
  const seen=new Set(), result={};
  while (cursor) {
    valid(!seen.has(cursor.id) && seen.size<MAX_LINEAGE_NODES);
    seen.add(cursor.id);
    if (cursor.stage==='bom') {result.bom=cursor;break;}
    if (cursor.stage==='whole_views') {result.whole=await artifactCheckpoint(dir,cursor.id);break;}
    valid(cursor.partId===partId);
    if (cursor.stage==='part_views') {
      result.views=await artifactCheckpoint(dir,cursor.id);
      valid(!ctx.base.viewId || ctx.base.viewId===cursor.id);
      if (ctx.viewsOnly) break;
    } else if (cursor.stage==='part_design') result.design=await artifactCheckpoint(dir,cursor.id);
    else valid(allMeshStages.includes(cursor.stage));
    if (!cursor.parent) break;
    cursor=await readReceipt(dir,cursor.parent);
  }
  return result;
}

export async function collectProtectedCheckpoints(ctx) {
  const graph=await import('./blender-agent.mjs');
  return graph.collectProtectedCheckpoints(ctx);
}

async function resolveUpstreamBomForRoute(dir, base) {
  if (!base || !['bom', 'whole_views'].includes(base.stage)) return null;
  const memo = new Map();
  const bomAncMemo = new Map();
  const artifactMemo = new Map();
  const visiting = new Set();
  let visitedCount = 0;

  const extractParentIds = (rec, {excludeId = ''} = {}) => {
    if (rec.parent !== undefined && rec.parent !== null && rec.parent !== '' && (typeof rec.parent !== 'string' || !uuid.test(rec.parent))) {
      throw Error('Invalid BOM checkpoint');
    }
    if (rec.parents !== undefined && rec.parents !== null && !Array.isArray(rec.parents)) {
      throw Error('Invalid BOM checkpoint');
    }
    const pIds = [];
    if (typeof rec.parent === 'string' && rec.parent && rec.parent !== excludeId) pIds.push(rec.parent);
    for (const pid of (rec.parents || [])) {
      if (typeof pid !== 'string' || !uuid.test(pid)) throw Error('Invalid BOM checkpoint');
      if (pid !== excludeId && !pIds.includes(pid)) pIds.push(pid);
    }
    return pIds;
  };

  async function walkBomAncestor(id, expectSigned) {
    if (visiting.has(id)) throw Error('Invalid BOM checkpoint');
    const depthBefore = visiting.size;
    const cacheKey = `${id}:${expectSigned ? 1 : 0}`;
    if (bomAncMemo.has(cacheKey)) {
      const cached = bomAncMemo.get(cacheKey);
      if (depthBefore + cached.maxDepth > MAX_LINEAGE_NODES) throw Error('Invalid BOM checkpoint');
      return cached;
    }
    if (depthBefore >= MAX_LINEAGE_NODES) throw Error('Invalid BOM checkpoint');
    if (++visitedCount > MAX_TOTAL_LINEAGE_NODES) throw Error('Invalid BOM checkpoint');
    visiting.add(id);
    try {
      const anc = dir ? await readReceipt(dir, id).catch(() => null) : null;
      if (!anc) throw Error('Invalid BOM checkpoint');
      const skipMirror = typeof anc.mirroredFrom === 'string' ? anc.mirroredFrom : '';
      const pIds = extractParentIds(anc, {excludeId: skipMirror});
      let nextSigned = expectSigned;
      if (artifactStages.includes(anc.stage)) {
        const ancSigned = Boolean(expectSigned || hasArtifactCrypto(anc));
        if (dir && ancSigned) {
          try { await artifactCheckpoint(dir, anc.id, artifactMemo); } catch { throw Error('Invalid BOM checkpoint'); }
        }
        try { validateArtifactMetadata(anc); } catch { throw Error('Invalid BOM checkpoint'); }
        nextSigned = ancSigned;
      }
      let maxChildDepth = 0;
      for (const pid of pIds) {
        const sub = await walkBomAncestor(pid, nextSigned);
        if (sub.maxDepth > maxChildDepth) maxChildDepth = sub.maxDepth;
      }
      const maxDepth = 1 + maxChildDepth;
      if (depthBefore + maxDepth > MAX_LINEAGE_NODES) throw Error('Invalid BOM checkpoint');
      const res = {maxDepth};
      bomAncMemo.set(cacheKey, res);
      return res;
    } finally {
      visiting.delete(id);
    }
  }

  async function walk(rec) {
    if (!rec || typeof rec.id !== 'string' || !uuid.test(rec.id)) throw Error('Invalid BOM checkpoint');
    if (visiting.has(rec.id)) throw Error('Invalid BOM checkpoint');
    const depthBefore = visiting.size;
    if (memo.has(rec.id)) {
      const cached = memo.get(rec.id);
      if (depthBefore + cached.maxDepth > MAX_LINEAGE_NODES) throw Error('Invalid BOM checkpoint');
      return cached;
    }
    if (depthBefore >= MAX_LINEAGE_NODES) throw Error('Invalid BOM checkpoint');
    if (++visitedCount > MAX_TOTAL_LINEAGE_NODES) throw Error('Invalid BOM checkpoint');
    visiting.add(rec.id);
    try {
      let signedHere = false;
      if (artifactStages.includes(rec.stage)) {
        if (dir && hasArtifactCrypto(rec)) {
          try { await artifactCheckpoint(dir, rec.id, artifactMemo); } catch { throw Error('Invalid BOM checkpoint'); }
          signedHere = true;
        }
        try { validateArtifactMetadata(rec); } catch { throw Error('Invalid BOM checkpoint'); }
      }
      if (rec.stage === 'bom') {
        const ancIds = dir ? extractParentIds(rec) : [];
        let maxAncDepth = 0;
        for (const pid of ancIds) {
          const sub = await walkBomAncestor(pid, signedHere);
          if (sub.maxDepth > maxAncDepth) maxAncDepth = sub.maxDepth;
        }
        const maxDepth = 1 + maxAncDepth;
        if (depthBefore + maxDepth > MAX_LINEAGE_NODES) throw Error('Invalid BOM checkpoint');
        const res = {bom: rec, maxDepth};
        memo.set(rec.id, res);
        return res;
      }
      const pIds = extractParentIds(rec);
      let foundBom = null;
      let maxChildDepth = 0;
      for (const pid of pIds) {
        const parentRec = dir ? await readReceipt(dir, pid).catch(() => null) : null;
        if (!parentRec) throw Error('Invalid BOM checkpoint');
        const sub = await walk(parentRec);
        if (sub.maxDepth > maxChildDepth) maxChildDepth = sub.maxDepth;
        if (sub.bom) {
          if (foundBom && foundBom.id !== sub.bom.id) throw Error('Invalid BOM checkpoint');
          foundBom = sub.bom;
        }
      }
      const maxDepth = 1 + maxChildDepth;
      if (depthBefore + maxDepth > MAX_LINEAGE_NODES) throw Error('Invalid BOM checkpoint');
      const res = {bom: foundBom, maxDepth};
      memo.set(rec.id, res);
      return res;
    } finally {
      visiting.delete(rec.id);
    }
  }

  return (await walk(base)).bom;
}

// Find the latest real assembly descending from THIS version, then freeze its
// sibling inputs. An earlier revision on a different fork is not a substitute.
export async function resolveRoute(dir,spec,base,ctx) {
  if (ctx?.state) {
    const {state:s}=ctx;
    valid((await resolveActiveBinding(ctx,base.partId,base.stage)).head.id===base.id);
    if (base.partId) {
      const route=s.plan.routes[base.partId],i=route.indexOf(base.stage);
      valid(i>=0 && spec.sequence.every((k,n)=>route[i+n]===k));
    }
  }
  if (base.mirroredFrom && uuid.test(base.mirroredFrom)) {
    throw Error('镜像派生件只读，请选中主侧源部件修订后自动同步镜像 / Derived mirrored checkpoints are read-only; refine the primary source part instead.');
  }
  const globalSource = ['bom','whole_views'].includes(base.stage);
  const bomRec = globalSource ? await resolveEffectiveBom(ctx??{dir,base},base.id) : null;
  if (globalSource && spec.partId) {
    const mirrorTarget = Array.isArray(bomRec?.parts)
      ? bomRec.parts.find(p => p?.id === spec.partId)?.mirrorOf
      : undefined;
    if (mirrorTarget) {
      throw Error(`镜像分件 ${spec.partId} 由主侧 ${mirrorTarget} 自动派生，请针对 ${mirrorTarget} 发起修订 / Mirrored part "${spec.partId}" derives from "${mirrorTarget}"; refine "${mirrorTarget}" instead.`);
    }
  }
  if (spec.partId && !globalSource && base.partId !== spec.partId) throw Error('Checkpoint part mismatch');
  spec.partId = base.partId || spec.partId || '';
  const bomParts = Array.isArray(bomRec?.parts) ? bomRec.parts : (Array.isArray(base.parts) ? base.parts : []);
  spec.partName = base.partName || bomParts.find(p=>p?.id===spec.partId)?.name || '';
  if (base.stage !== spec.sequence[0]) throw Error('Checkpoint stage mismatch / 版本阶段不匹配');
  if (spec.sequence.length === 1 && base.stage !== 'assembly') return;
  const all = ctx?.state ? await Promise.all(Object.values(ctx.state.bindings).map(id=>readReceipt(dir,id))) : await listReceipts(dir);
  const reachable = new Set([base.id]);
  if (ctx?.state && globalSource) for (const r of all) {
    if (!spec.partId || !r.partId || r.partId===spec.partId) reachable.add(r.id);
  }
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
    const inRange = r => spec.sequence.includes(r.stage) || (spec.sequence.includes('coloring') && ['clay','material'].includes(r.stage));
    const ids = [...new Set(downstream.filter(r=>r.partId && inRange(r)).map(r=>r.partId))];
    if (ids.length === 1 && !downstream.some(r=>r.partId && r.partId !== ids[0])) spec.partId = ids[0];
    else if (ids.length) spec.partIds = ids;
  }
  spec.partName ||= downstream.find(r=>r.partId && r.partId===spec.partId)?.partName || '';
  const ordinary = !spec.partId && meshSequence(end).includes(base.stage) && allMeshStages.includes(end);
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
    spec.partIds = spec.partIds.filter(pid => jobs.some(j => j.partId === pid));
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

// Verify that every assembled component (including components painted/materialed on top of an
// upstream mirrored mesh, e.g. `coloring(R1)` -> `R1` where `R1.mirroredFrom === L1`) derives from
// the exact active stage checkpoint of the primary component assembled alongside it (NEW-P1-01).
export async function verifyAssemblyMirrorConsistency(components, loadReceipt) {
  if (!Array.isArray(components) || !components.length) {
    return {ok: false, reason: 'invalid_assembly_components', failedPart: null};
  }
  const byPartId = new Map();
  for (const c of components) {
    if (!c || typeof c.id !== 'string' || !uuid.test(c.id) ||
        typeof c.partId !== 'string' || !partKey.test(c.partId) || byPartId.has(c.partId)) {
      return {ok: false, reason: 'invalid_assembly_components', failedPart: null};
    }
    byPartId.set(c.partId, c.id);
  }

  const activeStagesCache = new Map();
  async function getActiveStageMap(headId) {
    if (activeStagesCache.has(headId)) return activeStagesCache.get(headId);
    const head = await Promise.resolve(loadReceipt(headId)).catch(() => null);
    if (!head || !allMeshStages.includes(head.stage) || typeof head.partId !== 'string' || !partKey.test(head.partId)) {
      activeStagesCache.set(headId, null);
      return null;
    }
    const map = new Map();
    const seen = new Set();
    const stages = meshSequence(head.stage);
    let index = stages.indexOf(head.stage);
    let r = head;
    let terminatedAtMirror = false;
    while (index >= 0 && r && seen.size < MAX_LINEAGE_NODES) {
      if (typeof r.id !== 'string' || !uuid.test(r.id) || seen.has(r.id) ||
          r.partId !== head.partId || !stages.includes(r.stage)) {
        activeStagesCache.set(headId, null);
        return null;
      }
      seen.add(r.id);
      const rHasMirror = r.mirroredFrom !== undefined && r.mirroredFrom !== null && r.mirroredFrom !== '';
      if (r.stage === stages[index]) {
        map.set(r.stage, r.id);
        if (rHasMirror) { terminatedAtMirror = true; break; }
        if (--index < 0) break;
      } else if (r.stage === stages[index + 1]) {
        if (rHasMirror) { terminatedAtMirror = true; break; }
      } else {
        activeStagesCache.set(headId, null);
        return null;
      }
      r = (typeof r.parent === 'string' && uuid.test(r.parent))
        ? await Promise.resolve(loadReceipt(r.parent)).catch(() => null)
        : null;
    }
    if (index >= 0 && !terminatedAtMirror) {
      activeStagesCache.set(headId, null);
      return null;
    }
    activeStagesCache.set(headId, map);
    return map;
  }

  for (const comp of components) {
    const head = await Promise.resolve(loadReceipt(comp.id)).catch(() => null);
    if (!head || !allMeshStages.includes(head.stage) || head.partId !== comp.partId) {
      return {ok: false, reason: 'invalid_assembly_components', failedPart: head};
    }
    const seen = new Set();
    const stages = meshSequence(head.stage);
    let index = stages.indexOf(head.stage);
    let r = head;
    let terminatedAtMirror = false;
    while (index >= 0 && r && seen.size < MAX_LINEAGE_NODES) {
      if (typeof r.id !== 'string' || !uuid.test(r.id) || seen.has(r.id) ||
          r.partId !== head.partId || !stages.includes(r.stage)) {
        return {ok: false, reason: 'invalid_assembly_components', failedPart: head};
      }
      if (r !== head && r.stage !== stages[index] && r.stage !== stages[index + 1]) {
        return {ok: false, reason: 'invalid_assembly_components', failedPart: head};
      }
      seen.add(r.id);
      const rHasMirror = r.mirroredFrom !== undefined && r.mirroredFrom !== null && r.mirroredFrom !== '';
      if (rHasMirror) {
        if (typeof r.mirroredFrom !== 'string' || !uuid.test(r.mirroredFrom)) {
          return {ok: false, reason: 'invalid_mirror_source', failedPart: head};
        }
        const primarySrc = await Promise.resolve(loadReceipt(r.mirroredFrom)).catch(() => null);
        if (!primarySrc || primarySrc.stage !== r.stage ||
            typeof primarySrc.partId !== 'string' || !partKey.test(primarySrc.partId) ||
            primarySrc.partId === head.partId) {
          return {ok: false, reason: 'invalid_mirror_source', failedPart: head};
        }
        const assembledPrimaryHeadId = byPartId.get(primarySrc.partId);
        if (!assembledPrimaryHeadId) {
          return {ok: false, reason: 'mirror_assembly_source_mismatch', failedPart: head};
        }
        const primaryStageMap = await getActiveStageMap(assembledPrimaryHeadId);
        if (!primaryStageMap || primaryStageMap.get(r.stage) !== r.mirroredFrom) {
          return {ok: false, reason: 'mirror_assembly_source_mismatch', failedPart: head};
        }
        terminatedAtMirror = true;
        break;
      }
      if (r.stage === stages[index]) {
        if (--index < 0) break;
      }
      r = (typeof r.parent === 'string' && uuid.test(r.parent))
        ? await Promise.resolve(loadReceipt(r.parent)).catch(() => null)
        : null;
    }
    if (index >= 0 && !terminatedAtMirror) {
      return {ok: false, reason: 'missing_quality_prerequisite', failedPart: head};
    }
  }
  return {ok: true, reason: '', failedPart: null};
}

export async function assemblyConfig({draftDir,branch,current,name,load,lineage=[],expected,mirrorOverrides=null,ctx}) {
  if (ctx?.state) expected=await Promise.all(ctx.state.plan.partIds.map(async partId=>({partId,
    headId:(await resolveActiveBinding(ctx,partId,ctx.state.plan.routes[partId].at(-1))).head.id})));
  const manifest = name ? await readManifest(draftDir,name) : null;
  let parts = manifest?.parts;
  const old = branch?.components;
  if (old && branch.partId) {
    if (manifest) throw Error('单件优化请直接运行 assemble，其他部件及变换已锁定 / Use assemble without a manifest');
    if (!old.some(p=>p.partId===branch.partId)) throw Error('Part not present in assembly');
    const hasOverride = partId => Boolean(
      mirrorOverrides && (mirrorOverrides instanceof Map ? mirrorOverrides.has(partId) : Object.hasOwn(mirrorOverrides, partId))
    );
    const getOverride = partId => mirrorOverrides instanceof Map ? mirrorOverrides.get(partId) : mirrorOverrides[partId];
    parts = old.map(p=>p.partId===branch.partId ? {...p,id:current.id} : (hasOverride(p.partId) ? {...p,id:getOverride(p.partId)} : p));
  } else if (old && branch.jobs) {
    if (manifest) throw Error('Use assemble without a manifest to preserve existing placements');
    parts = old.map(p=>{
      if (!branch.partIds.includes(p.partId)) return p;
      const replacement = lineage.findLast(r=>r.partId===p.partId && allMeshStages.includes(r.stage));
      if (!replacement) throw Error(`Missing new component: ${p.partId}`);
      return {...p,id:replacement.id};
    });
  } else if (!parts && old) parts = old;
  if (!Array.isArray(parts) || !parts.length || parts.length>64) throw Error('Expected 1–64 assembly parts');
  const components = [], inputs = [], seen = new Set(), loadedById = new Map();
  for (const p of parts) {
    const asset = await load(p.id);
    if (!allMeshStages.includes(asset.stage) || !asset.partId || seen.has(asset.partId) || (p.partId && p.partId!==asset.partId)) throw Error('Assembly requires unique, verified part models');
    seen.add(asset.partId);
    loadedById.set(asset.id, asset);
    const position = p.position ?? [0,0,0], rotation = p.rotation ?? [0,0,0], scale = normalizePlacementScale(p.scale);
    if (![position,rotation].every(v=>Array.isArray(v) && v.length===3 && v.every(n=>Number.isFinite(n) && Math.abs(n)<=10000)) || !Number.isFinite(scale) || scale<=0 || scale>1000) throw Error('Invalid placement');
    const component = {id:asset.id,partId:asset.partId,partName:asset.partName || asset.partId,position,rotation,scale};
    components.push(component);
    inputs.push({...component,fbx:asset.fbxPath});
  }
  const mirrorCheck = await verifyAssemblyMirrorConsistency(
    components,
    id => loadedById.has(id) ? loadedById.get(id) : load(id)
  );
  if (!mirrorCheck.ok) {
    throw Error('镜像分件必须与当前拼装中的主侧源部件版本一致 / Mirrored component must derive from the primary component in this assembly');
  }
  if (old && branch.sequence[0]==='assembly' && (old.length!==components.length || old.some(a=>!components.some(b=>b.id===a.id)))) throw Error('Assembly-only refinement must retain source components');
  if (expected) verifyJoin(expected,components);
  return {components,parts:inputs};
}
