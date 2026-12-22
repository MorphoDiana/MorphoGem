// A refinement is an explicit, run-local branch, never a mutation of graph edges.
import fs from 'node:fs/promises';
import path from 'node:path';
import {atomicWrite} from '../server-blender.mjs';

import {orderedStages as stages, uuid, partKey} from './agent-route.mjs';
export function refinementSpec(request, key) {
  if (!request) return null;
  const {checkpointId,fromStage,throughStage,part='',partId=''} = request;
  if (request.key !== key || !uuid.test(checkpointId) || typeof checkpointId !== 'string' ||
      typeof part !== 'string' || part.length > 200 || /[\x00-\x1f]/.test(part) ||
      typeof partId !== 'string' || (partId && !partKey.test(partId)) || fromStage === 'final' ||
      !stages.includes(fromStage) || stages.indexOf(throughStage) < stages.indexOf(fromStage)) {
    throw Error('版本已过期或续跑范围无效，请刷新 Agent 流程 / Stale checkpoint or invalid refinement range');
  }
  return {checkpointId,partId,part:part.trim(),sequence:stages.slice(stages.indexOf(fromStage),stages.indexOf(throughStage)+1)};
}

export async function prepareBranch(dir,run,spec,asset) {
  const shared = spec.parallelPart && spec.partId && ['bom','whole_views'].includes(asset.stage);
  if (!uuid.test(run) || asset.id !== spec.checkpointId || (!shared && asset.stage !== spec.sequence[0])) throw Error('Checkpoint stage mismatch / 版本阶段不匹配');
  const folder = path.join(dir,`refine-${run}`);
  await fs.mkdir(folder);
  const script = asset.scriptPath || (spec.priorBuilder && path.join(dir,spec.priorBuilder,'build.py'));
  if (script) await fs.copyFile(script,path.join(folder,'build.py'));
  for (const name of Object.values(asset.images || {})) {
    await fs.copyFile(path.join(dir,asset.id,name),path.join(folder,name));
  }
  if (asset.images) await atomicWrite(path.join(folder,'source-artifact.json'),JSON.stringify(asset,null,2));
  if (spec.components) await atomicWrite(path.join(folder,'assembly-inputs.json'),JSON.stringify({parts:spec.components},null,2));
  const base = {id:asset.id,stage:asset.stage,partId:asset.partId || '',partName:asset.partName || '',viewId:asset.viewId || null,fingerprint:asset.fingerprint};
  await atomicWrite(path.join(folder,'selected.json'),JSON.stringify(base));
  await atomicWrite(path.join(folder,'branch.json'),JSON.stringify(spec));
  return {folder,base};
}

export async function branchFolder(dir,run) {
  if (!uuid.test(run)) return dir;
  const folder = path.join(dir,`refine-${run}`);
  try {
    const st = await fs.lstat(folder);
    if (!st.isDirectory()) throw Error('Invalid refinement folder');
    return folder;
  } catch (e) { if (e.code === 'ENOENT') return dir; throw e; }
}

// Follow actual verified FBX receipts, not the agent's prose, ordinal dates or
// an unrelated selected version. A revision at any stage invalidates its tail.
export async function refinementProgress(spec,run,choice,load) {
  if (spec.jobs) return parallelProgress(spec,run,choice,load);
  const lineage = [], seen = new Set();
  let id = choice?.id;
  while (id !== spec.checkpointId) {
    if (!uuid.test(id) || seen.has(id) || seen.size >= 128) throw Error('Invalid refinement lineage / 续跑版本链无效');
    seen.add(id);
    const asset = await load(id);
    if (asset.createdBy !== run || !spec.sequence.includes(asset.stage)) throw Error('Checkpoint outside refinement / 不能跨分支选用旧版本');
    if (spec.partId && !['bom','whole_views','assembly','final'].includes(asset.stage) && asset.partId !== spec.partId) {
      throw Error('Refinement cannot replace a different component');
    }
    if (asset.stage === 'assembly' && spec.components && spec.partId) {
      if (asset.components?.length !== spec.components.length || spec.components.some(p => {
        const actual = asset.components.find(a => a.partId === p.partId);
        return !actual || (p.partId === spec.partId ? actual.id !== asset.parent : actual.id !== p.id) ||
          ['position','rotation','scale'].some(k=>JSON.stringify(p[k]) !== JSON.stringify(actual[k]));
      })) throw Error('Unrelated assembly component or transform changed');
    }
    lineage.push(asset);
    id = asset.parent;
  }
  let index = -1;
  for (const asset of lineage.reverse()) {
    const next = spec.sequence.indexOf(asset.stage);
    if (next > index + 1) throw Error('Skipped a required stage / 缺少前置修订阶段');
    index = next;
  }
  return {asset:lineage.at(-1),remaining:spec.sequence.slice(index+1),lineage};
}

// Whole-model replay has several independent legs. The execution cursor is not
// a dependency: do not connect the last mesh of A to the first image of B.
async function parallelProgress(spec,run,choice,load) {
  const ids=choice.pathIds || [];
  if (!Array.isArray(ids) || ids.length>spec.jobs.length || (ids.at(-1)||spec.checkpointId)!==choice.id) throw Error('Invalid replay cursor');
  const lineage=[], heads=new Map();
  let shared=spec.checkpointId;
  for (const id of ids) {
    const task=spec.jobs[lineage.length];
    const item=await load(id);
    const owner = spec.parallelRuns?.find(p => p.partId === task.partId)?.runId ?? run;
    if (item.createdBy!==owner || item.stage!==task.stage || (item.partId||'')!==task.partId) throw Error('Unexpected replay version');
    if (task.stage==='assembly') {
      for (const p of spec.components) {
        const source=item.components?.find(c=>c.partId===p.partId);
        if (!source || source.id!==(heads.get(p.partId)||p.id)) throw Error('Assembly uses a stale component');
      }
    } else if (item.parent!==(heads.get(task.partId)||shared)) throw Error('Unexpected replay parent');
    if (task.partId) heads.set(task.partId,id);
    else shared=id;
    lineage.push(item);
  }
  return {lineage,asset:lineage.at(-1),remaining:spec.sequence.slice(ids.length),shared,heads};
}
