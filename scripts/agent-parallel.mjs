import path from 'node:path';
import fs from 'node:fs/promises';
import {randomUUID} from 'node:crypto';
import {atomicWrite} from '../server-blender.mjs';
import {checkpoint,readSelection} from './blender-agent.mjs';
import {prepareBranch,refinementProgress} from './agent-refinement.mjs';
import {modelStages,readReceipt} from './agent-route.mjs';
import {qualityIssue,qualityMessage,savePolicy,stageBudget} from './agent-quality.mjs';

// A lane owns its CLI session, draft and selection. Receipts are immutable UUID
// folders shared for inspection only. Never advance the master cursor from a lane.
export async function runPartPool(parts,limit,work,assertCurrent) {
  if (!Number.isInteger(limit) || limit < 1 || limit > 8) throw Error('Invalid parallelism');
  let cursor = 0;
  async function lane() {
    while (cursor < parts.length) {
      assertCurrent();
      const part = parts[cursor++];
      part.status = 'running';
      try {
        await work(part);
        assertCurrent();
        part.status = 'completed';
      } catch (error) {
        part.status = 'failed';
        assertCurrent();
        part.error = String(error.message).slice(0,320);
      }
    }
  }
  // Wait for all active processes to drain, including when Stop has been pressed.
  const results = await Promise.allSettled(Array.from({length:Math.min(limit,parts.length)},lane));
  assertCurrent();
  const rejected = results.find(r => r.status === 'rejected');
  if (rejected) throw rejected.reason;
}

async function findBom(dir,base) {
  let item = base;
  const seen = new Set();
  while (item.stage === 'whole_views' && item.parent && !seen.has(item.id)) {
    seen.add(item.id);
    item = await readReceipt(dir,item.parent);
  }
  return item.stage === 'bom' ? checkpoint(dir,item.id) : null;
}

export async function runParallelParts({dir,draftDir,run,spec,settings,assertCurrent,execute,onState,audited}) {
  if (spec && !spec.jobs) return;
  const choice = await readSelection(draftDir);
  if (choice?.run !== run || !['bom','whole_views'].includes(choice.stage)) return;
  const offset = choice.pathIds?.length || 0;
  if (spec && !spec.jobs[offset]?.partId) return; // still waiting for shared views
  const base = await checkpoint(dir,choice.id);
  const bom = await findBom(dir,base);
  const ids = spec?.partIds || bom?.parts.map(p=>p.id);
  if (!ids || ids.length < 2) return;
  if (spec && bom && (ids.length !== bom.parts.length || ids.some(id=>!bom.parts.some(p=>p.id===id)))) {
    throw Error('Replay must keep the original BOM part IDs / 续跑必须保留原拆件编号');
  }
  if (!spec && settings.parts && settings.parts !== ids.length) throw Error(`BOM: expected ${settings.parts} parts, got ${ids.length}`);
  const limit = settings.concurrency;
  const parts = ids.map(partId => ({partId,partName:bom?.parts.find(p=>p.id===partId)?.name ||
    spec?.jobs.find(j=>j.partId===partId)?.partName || partId,runId:randomUUID(),status:'queued',headId:''}));
  const batch = {baseId:base.id,limit,parts};
  const branches = new Map();
  const paths = new Map();
  onState(batch);
  const processPart = async part => {
    const {runId,partId,partName} = part;
    const jobs = spec?.jobs.filter(j=>j.partId===partId);
    const sequence = jobs?.map(j=>j.stage) || ['part_design','part_views',...modelStages];
    if (!sequence.length) throw Error('Empty part route');
    const plan = {checkpointId:base.id,partId,partName,parallelPart:true,sequence,jobs};
    let folder = branches.get(runId);
    if (!folder) {
      ({folder} = await prepareBranch(dir,runId,plan,base));
      await savePolicy(folder,runId,settings);
      branches.set(runId,folder);
    }
    assertCurrent();
    const progress = choice => refinementProgress(plan,runId,choice,id=>checkpoint(dir,id));
    let current = await readSelection(folder);
    let verified = await progress(current);
    const seen = new Set();
    let attemptId = current.id;
    for (;;) {
      // A transport retry may find a valid FBX saved just before a failed
      // audit. Its score alone does not authorize continuing or joining.
      if (audited && verified.lineage.some(r=>modelStages.includes(r.stage) && !audited.has(r.id))) {
        throw Error('独立审核未完成 / Missing independent audit');
      }
      const failed = await qualityIssue(dir,verified.asset,settings);
      let pending = verified.remaining, feedback = '';
      if (failed) {
        const budget = await stageBudget(dir,runId,failed.stage,partId,settings);
        feedback = qualityMessage(failed,budget);
        part.exhausted = budget.attempt >= budget.limit;
        if (part.exhausted || seen.has(attemptId) || failed.id!==verified.asset.id) throw Error(feedback);
        pending = [failed.stage,...pending];
      } else if (!pending.length || seen.has(attemptId)) break;
      seen.add(attemptId);
      assertCurrent();
      const result = await execute({part,folder,baseId:base.id,bomId:bom?.id,sequence:pending,total:parts.length,current,feedback});
      assertCurrent();
      current = await readSelection(folder);
      // The host can restore an older selection after a regression. Count the
      // actual attempt, not the restored checkpoint, when detecting stalls.
      attemptId = result?.attemptId || current.id;
      verified = await progress(current);
      // Only model checkpoints warrant another quality turn. Missing inputs
      // without a build use the ordinary one-time transport retry.
      if (!modelStages.includes(verified.asset?.stage)) break;
    }
    if (verified.remaining.length || !verified.asset || verified.asset.partId !== partId) {
      throw Error(`Missing verified stages: ${verified.remaining.join(', ')}`);
    }
    paths.set(partId,verified.lineage.map(r=>r.id));
    part.headId = verified.asset.id;
    delete part.error;
  };
  await runPartPool(parts,limit,processPart,assertCurrent);
  const retry = parts.filter(p=>p.status==='failed' && !p.exhausted);
  if (retry.length) await runPartPool(retry,limit,processPart,assertCurrent);
  const failed = parts.filter(p=>p.status!=='completed');
  if (failed.length) throw Error('部件未完成，已阻止拼装 / Assembly blocked: '+failed.map(p=>`${p.partId}: ${p.error}`).join('; ').slice(0,1600));
  assertCurrent();
  if ((await readSelection(draftDir))?.id !== base.id || (await checkpoint(dir,base.id)).sha256 !== base.sha256) {
    throw Error('Shared input changed while building parts');
  }
  if (spec) {
    // The historical replay cursor is serialized in the original route order,
    // never completion order. The per-part parents still point at the shared base.
    const pathIds = [...choice.pathIds,...ids.flatMap(id=>paths.get(id))];
    const merged = {...choice,pathIds,id:pathIds.at(-1)};
    spec.parallelRuns = parts.map(({partId,runId})=>({partId,runId}));
    const {asset} = await refinementProgress(spec,run,merged,id=>checkpoint(dir,id));
    Object.assign(merged,{stage:asset.stage,partId:asset.partId,partName:asset.partName,viewId:asset.viewId,fingerprint:asset.fingerprint});
    await atomicWrite(path.join(draftDir,'branch.json'),JSON.stringify(spec));
    await atomicWrite(path.join(draftDir,'selected.json'),JSON.stringify(merged));
  }
  const assemble = !spec || spec.sequence.includes('assembly');
  if (assemble) {
    await atomicWrite(path.join(draftDir,`join-${run}.json`),JSON.stringify(parts.map(({partId,headId})=>({partId,headId}))));
    if (!spec) await atomicWrite(path.join(draftDir,'join.json'),JSON.stringify({parts:parts.map(({partId,headId})=>({partId,id:headId,position:[0,0,0],rotation:[0,0,0],scale:1}))},null,2));
  }
  return {...batch,assemble};
}
