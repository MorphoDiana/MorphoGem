// A refinement is an explicit, run-local branch, never a mutation of graph edges.
import fs from 'node:fs/promises';
import path from 'node:path';
import {atomicWrite} from '../server-blender.mjs';

const stages = ['clay','coloring','material'];
const uuid = /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/;
export function refinementSpec(request, key) {
  if (!request) return null;
  const {checkpointId,fromStage,throughStage,part=''} = request;
  if (request.key !== key || !uuid.test(checkpointId) || typeof checkpointId !== 'string' ||
      typeof part !== 'string' || part.length > 200 || /[\x00-\x1f]/.test(part) ||
      !stages.includes(fromStage) || stages.indexOf(throughStage) < stages.indexOf(fromStage)) {
    throw Error('版本已过期或续跑范围无效，请刷新 Agent 流程 / Stale checkpoint or invalid refinement range');
  }
  return {checkpointId,part:part.trim(),sequence:stages.slice(stages.indexOf(fromStage),stages.indexOf(throughStage)+1)};
}

export async function prepareBranch(dir,run,spec,asset) {
  if (!uuid.test(run) || asset.id !== spec.checkpointId || asset.stage !== spec.sequence[0]) throw Error('Checkpoint stage mismatch / 版本阶段不匹配');
  const folder = path.join(dir,`refine-${run}`);
  await fs.mkdir(folder);
  await fs.copyFile(asset.scriptPath,path.join(folder,'build.py'));
  const base = {id:asset.id,stage:asset.stage,fingerprint:asset.fingerprint};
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
  const lineage = [], seen = new Set();
  let id = choice?.id;
  while (id !== spec.checkpointId) {
    if (!uuid.test(id) || seen.has(id) || seen.size >= 128) throw Error('Invalid refinement lineage / 续跑版本链无效');
    seen.add(id);
    const asset = await load(id);
    if (asset.createdBy !== run || !spec.sequence.includes(asset.stage)) throw Error('Checkpoint outside refinement / 不能跨分支选用旧版本');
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
