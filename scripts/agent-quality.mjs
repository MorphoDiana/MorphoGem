// The host owns the policy. CLI processes share a frozen copy for this run;
// the publication and part barriers independently use the in-memory settings.
import path from 'node:path';
import {atomicWrite} from '../server-blender.mjs';
import {modelSettings} from '../public/agent-model-settings.mjs';
import {listReceipts,modelStages,readManifest,readReceipt,uuid} from './agent-route.mjs';

export async function savePolicy(folder,run,settings) {
  await atomicWrite(path.join(folder,`quality-${run}.json`),JSON.stringify(settings));
}

export async function readPolicy(folder,run) {
  if (!uuid.test(run)) return null;
  try { return modelSettings(await readManifest(folder,`quality-${run}.json`)); }
  catch (e) {
    // Standalone, pre-policy CLI workspaces have no host run.
    if (e.code === 'ENOENT' && process.env.MORPHOGEM_QUALITY_RUN !== run) return null;
    throw e;
  }
}

export function qualityPrompt(settings) {
  const targets = modelStages.map(s=>`${s} >= ${settings[s+'Threshold']}`).join(', ');
  return `MANDATORY quality gates: ${targets}. Maximum ${settings.maxIterations} builds INCLUDING the first, per stage per component in this run. Create comparable orthographic references before clay. Missing scores fail. After one mesh checkpoint stop for host comparison and a fresh visual audit. On a repair turn stay at that stage, use the selected best script and independent review to fix the largest real discrepancy. Do not perform your own rollback. Never alter receipts, scores, policy or references to pass. Never advance, assemble or deliver a failed version. At the limit stop and report the best checkpoint, scores and remaining defects.`;
}

export function passes(asset,settings) {
  return Number.isFinite(asset.score) && asset.score >= settings[asset.stage+'Threshold'] && asset.score <= 100;
}

// Re-selecting an older checkpoint or restarting a worker must not reset the budget.
export async function stageBudget(dir,run,stage,partId,settings) {
  const history = (await listReceipts(dir)).filter(r=>r.createdBy===run && r.stage===stage && (r.partId||'')===(partId||''));
  const best = history.reduce((a,b)=>Number.isFinite(b.score) && (!a || b.score>a.score) ? b : a,null);
  return {target:settings[stage+'Threshold'],attempt:history.length,limit:settings.maxIterations,bestId:best?.id,bestScore:best?.score};
}

export function qualityMessage(asset,budget) {
  const {target,attempt,limit,bestId,bestScore} = budget;
  const stop = attempt>=limit;
  return `${asset.partId || '整模'} · ${asset.stage} · ${asset.score ?? '未评分 / unscored'} / ${target} · ${attempt}/${limit} · ${stop ? '达到迭代上限，已暂停 / Quality iteration limit reached; stop' : '评分未达标，请修正并重试 / Quality threshold not met; fix and retry this stage'}${bestId ? ` · 最佳 / best ${bestScore}: ${bestId}` : ''}`;
}

// Check the most recent revision of each upstream stage. Earlier failures of
// that same stage are audit history, not permanent vetoes on a repaired model.
export async function qualityIssue(dir,asset,settings) {
  if (!asset) return null;
  if (asset.stage==='final') {
    asset = await readReceipt(dir,asset.parent);
    if (![...modelStages,'assembly'].includes(asset.stage)) throw Error('Invalid final quality source');
  }
  if (asset.stage==='assembly') {
    if (!asset.components?.length) throw Error('No quality-verified assembly components');
    for (const component of asset.components || []) {
      const part = await readReceipt(dir,component.id);
      if (!modelStages.includes(part.stage) || part.partId!==component.partId) throw Error('Invalid quality gate component');
      const issue = await qualityIssue(dir,part,settings);
      if (issue) return issue;
    }
    return null;
  }
  if (!modelStages.includes(asset.stage)) return null;
  let index = modelStages.indexOf(asset.stage);
  const seen = new Set();
  let r = asset;
  while (index>=0) {
    if (!r || seen.has(r.id) || (r.partId||'')!==(asset.partId||'')) throw Error(`Missing quality prerequisite: ${modelStages[index]}`);
    seen.add(r.id);
    if (r.stage===modelStages[index]) {
      if (!passes(r,settings)) return r;
      if (--index<0) break;
    } else if (r.stage!==modelStages[index+1]) throw Error(`Missing quality prerequisite: ${modelStages[index]}`);
    r = r.parent ? await readReceipt(dir,r.parent) : null;
  }
  return null;
}

export async function beforeBuild(dir,run,stage,partId,current,settings) {
  const index = modelStages.indexOf(stage);
  if (index>0) {
    if (!current || (current.partId||'')!==partId || ![stage,modelStages[index-1]].includes(current.stage)) {
      throw Error(`Quality gate: first complete ${modelStages[index-1]} for ${partId || 'whole model'}`);
    }
    // Reworking a failed stage is allowed, advancing past it is not.
    const source = await readReceipt(dir,current.id);
    if (source.stage!==current.stage || (source.partId||'')!==partId) throw Error('Invalid quality source');
    const issue = await qualityIssue(dir,source,settings);
    if (issue && issue.stage!==stage) throw Error(qualityMessage(issue,await stageBudget(dir,run,issue.stage,partId,settings)));
  }
  const budget = await stageBudget(dir,run,stage,partId,settings);
  if (budget.attempt>=budget.limit) throw Error(qualityMessage({stage,partId,score:budget.bestScore},budget));
  return {...budget,attempt:budget.attempt+1};
}
