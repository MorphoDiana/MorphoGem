import fs from 'node:fs/promises';
import path from 'node:path';
import {randomUUID} from 'node:crypto';
import {estimateProduction,imageAttemptMicros as imageFeeMicros} from '../public/production-budget.mjs';
import {masterModelingContext} from '../scripts/agent-model-plan.mjs';
import {artifactCheckpoint,recordArtifact,validateArtifactMetadata} from '../scripts/agent-artifacts.mjs';
import {partStageSequence,tripoSteps,tripoStages,bindingProof,assertBindingProof,boundHead} from '../scripts/agent-route.mjs';
import {pendingPublication,assertProjectWritable,clearPublication,commitPublication,stagePublication,bindingContext,resolveWorkspace,currentWorkspace,recoverPublicationBarrier,
  deterministicId,withTargets} from './server-project-tx.mjs';
import {exportTraceCheckpoints,selectCheckpointsForExport,normalizeExportOptions,MESH_STAGES,STAGE_PRIORITY} from '../scripts/agent-export.mjs';
import {buildProviderToolSchemas,digest,guard,MASTER_ACTIONS,matchesDefinition,normalizeAdapterEnvelope,
  parseFrame,publicError,validateCanonicalRequest} from '../scripts/master-schema.mjs';
import {createMasterLedger,eventPage,activeTime,consumeWake,debit,effectiveParallel,exceedsWorkerLimits,releaseReservation,
  remainingQuota,reserveBudget,reserveImageFee,settleBudget,settleWorkerBudget,tightenBudget} from './server-master-ledger.mjs';
import {AsyncLocalStorage} from 'node:async_hooks';
import {createInputTurn,createPreviewStore} from './server-agent-runtime.mjs';
import {compileJobs,nextQueuedJob,refillPartJobs,claimJob,executeOneStage,settleJob,evaluateMilestone,stageKey,stageAttempts,viewRejectionCounts,
  heldPartPin,localPartFailure,matchingMirrorAudit} from '../scripts/agent-parallel.mjs';
import {viewIssueKeys} from '../scripts/view-issue-progress.mjs';
import {viewAuditIssues} from '../scripts/agent-quality.mjs';
import {stageEdit,queueStageEdit,selectStageHead,revisionContext} from './server-stage-edits.mjs';

import {createProjectSkills,compileSkillConstraints,checkSkillMetrics,skillIndex} from './server-project-skills.mjs';

const reads=['status','inspect','skill'];
const quiet=['IDLE','READY','PAUSED','DECISION'];
const terminal=['COMPLETED','FAILED'];
const id=v=>matchesDefinition('uuid',v);
const validDigest=v=>matchesDefinition('hash',v);
const stale=(s,partId)=>Math.max(0,...Object.values(s.progress).filter(g=>partId===undefined || g.partId===partId).map(g=>g.stale));
const subset=(ids,allowed)=>ids.every(x=>allowed.includes(x));
const byId=(table,key)=>{ guard(Object.hasOwn(table,key),'NOT_FOUND'); return table[key]; };
const productionRead=(action,a)=>action==='status' || action==='inspect' || action==='skill' && a.op!=='propose';
const closing=(action,a)=>['advance','pause'].includes(action) || action==='verify' && a.scope==='delivery';
// Scope the credential-free reservation to the one in-flight job effect, also
// when several different parts or reviews are running concurrently.
const apiPermits=new AsyncLocalStorage();
export function reserveApiEffect(meta) {
  const take=apiPermits.getStore();
  guard(take,'SCOPE_DENIED');
  return take(meta);
}

function repairDecision(s) {
  const d=s.pendingDecision;
  return d?.allowed?.includes('revise') && !d.requiresUser && !s.userGate && !s.pauseMode &&
    d.reasons?.length && d.reasons.every(code=>['QUALITY_FAILED','NO_PROGRESS'].includes(code));
}
// A stalled branch that is waiting behind independent work must not be
// included in a different part's strategy or make that part unclaimable.
const blockingGroups=s=>Object.entries(s.progress??{}).filter(([key,g])=>g.blocked && !heldPartPin(s.branches?.[key]));
function failedRepairHeads(s) {
  const d=s.pendingDecision;
  // STALE includes older versions. Only the active ledger binding is actionable.
  const rows=d.kind==='STALE'?d.evidence?.candidates:d.evidence?.heads;
  const ids=new Set((rows??[]).map(h=>h.id));
  // A STALE card compares the worst part's history. Its siblings may have
  // reached the same stop in parallel and must all be revised before dispatch.
  for (const [key] of blockingGroups(s)) ids.add(s.bindings[key]);
  return [...ids].map(id=>s.heads[id]).filter(h=>h && !h.passed &&
    s.audits[h.id]==='failed' && s.bindings[stageKey(h.partId,h.stage)]===h.id);
}

const imageStops=['permission','image_tool','reference_limit','api_auth','api_rejected','api_no_image','api_url'];
const imageRouteIds=['gemini_image','openai_image','codex','antigravity'];
function imageFailureFor(s,job) {
  if (job.errorCode!=='PROVIDER_UNAVAILABLE') return;
  // A successful fallback supersedes the capacity refusal for that camera.
  // Object order changes after a ledger reload. Use the host's attempt order.
  const attempts=Object.values(s.externalEffects).filter(e=>e.jobId===job.jobId && /^image(?:_cli)?-\d+$/.test(e.step))
    .sort((a,b)=>Number(b.step.split('-')[1])-Number(a.step.split('-')[1]));
  const failures=attempts.filter((e,i)=>e.imageFailure && (!e.imageView ||
    !attempts.slice(0,i).some(next=>next.imageView===e.imageView && next.status==='settled')));
  return (failures.find(e=>imageStops.includes(e.imageFailure))??failures[0])?.imageFailure;
}

// Count failed jobs only after the configured fallback chain has ended.
// Rate limits on the way to a successful result do not count. An unknown
// outcome is handled separately and must never be automatically replayed.
function stopImageRetries(s,job) {
  const failure=imageFailureFor(s,job);
  if (!failure) return false;
  if (imageStops.includes(failure)) return true;
  if (job.stage!=='whole_views' || job.kind!=='produce') return false;
  const ids=s.branches['root:whole_views']?.jobIds;
  if (ids?.at(-1)!==job.jobId || ids.length<2) return false;
  const previous=Object.values(s.operations).flatMap(op=>op.jobs).find(j=>j.jobId===ids.at(-2));
  return !!previous && previous.sourceId===job.sourceId && previous.epoch===job.epoch && !!imageFailureFor(s,previous);
}

function failedPartSheet(j) {
  return j.stage==='part_views' && j.kind==='produce' && j.status==='failed' &&
    j.errorCode==='QUALITY_FAILED' && !j.headId;
}

const failurePins=evidence=>evidence?.partFailures??evidence?.viewFailures;
function heldPartJobs(s,pins) {
  const refs=pins??(s.plan?.partIds??[]).flatMap(id=>s.plan.routes[id].map(stage=>
    heldPartPin(s.branches[stageKey(id,stage)]))).filter(Boolean);
  return refs.map(({operationId,jobId})=>{
    const job=s.operations[operationId]?.jobs.find(j=>j.jobId===jobId);
    guard(job?.partId && job.status==='failed' && s.plan.routes[job.partId]?.includes(job.stage),'LINEAGE_INVALID');
    return job;
  });
}

function decisionOperation(s) {
  const d=s.pendingDecision;
  if (d?.kind!=='BATCH_EXCEPTION') return;
  // A deferred decision can cover failures from several operations. Its
  // wake belongs to the settling sibling, not to any of those failures.
  if (failurePins(d.evidence)) return {closed:true,jobs:heldPartJobs(s,failurePins(d.evidence))};
  const cause=s.wakeQueue.find(w=>w.decisionId===d.decisionId && w.operationId);
  return s.operations[cause?.operationId];
}

// A tool-free native reviewer can exit without a verdict. Only a known
// failure of that particular call is safe to retry. In particular a timed
// out image generation, paid request or Tripo submission is never eligible.
function interruptedReview(s,job) {
  if (s.track!=='cli' || job.status!=='failed' || job.errorCode!=='PROVIDER_UNAVAILABLE' ||
      job.headId || job.epoch!==s.epoch || !['whole_views','part_design','part_views'].includes(job.stage)) return false;
  if (job.kind==='audit_only') {
    if (s.audits[job.sourceId]!=='missing' || s.heads[job.sourceId]?.hardVeto ||
        s.bindings[stageKey(job.partId,job.stage)]!==job.sourceId) return false;
  } else if (job.kind!=='produce' || job.stage!=='whole_views' || job.viewEdit || job.sourceId!==s.activeBomId) return false;
  const effects=Object.values(s.externalEffects).filter(e=>e.jobId===job.jobId);
  const failed=effects.filter(e=>e.status==='failed');
  return failed.length===1 && effects.every(e=>e.inputDigest===s.inputDigest && ['settled','failed'].includes(e.status)) &&
    failed.every(e=>/^review-\d+$/.test(e.step) && !e.feeId && !e.createdOpId && !e.providerRef &&
      e.sourceId===job.sourceId && e.resultDigest===digest(null));
}

function reviewBatch(s,op) {
  const failed=op?.jobs?.filter(j=>j.status==='failed');
  return op?.closed && failed?.length && failed.every(j=>interruptedReview(s,j)) &&
    !Object.values(s.externalEffects).some(e=>['unknown','submitted','intent'].includes(e.status));
}

// A missing verdict on an immutable mirror leaves the original mesh waiting
// for review. Never use this path to replace a verdict or repeat a sent call.
function missingMirrorReview(s,j) {
  if (j.kind!=='audit_only' || !j.mirrorOf || j.status!=='failed' || j.headId || j.epoch!==s.epoch ||
      !['AUDIT_MISSING','TIMEOUT'].includes(j.errorCode) || s.auditRefs?.[j.sourceId]) return false;
  const h=boundHead(s,j.partId,j.stage),part=s.bom.parts.find(p=>p.id===j.partId);
  return h?.id===j.sourceId && !h.passed && !h.hardVeto && part?.mirrorOf===j.mirrorOf &&
    matchingMirrorAudit(s,part,j.stage)==='missing' &&
    !Object.values(s.externalEffects).some(e=>e.jobId===j.jobId && e.status!=='not_sent');
}

// A capacity refusal is conclusive. Only a CLI-only fan-out with a saved
// front can continue automatically. beforeClaim re-reads the pinned draft.
function partialCliViews(s,op) {
  if (!op?.closed || op.jobs?.length!==1 || s.track!=='cli' ||
      (s.meter.imageApi?.limitMicros??s.meter.limit.maxCostMicros)!==0) return false;
  const [j]=op.jobs;
  if (j.stage!=='whole_views' || j.kind!=='produce' || j.status!=='failed' || j.errorCode!=='PROVIDER_UNAVAILABLE' ||
      j.epoch!==s.epoch || j.headId || j.viewEdit || j.sourceId!==s.activeBomId) return false;
  const all=Object.values(s.externalEffects),effects=all.filter(e=>e.jobId===j.jobId);
  return effects.some(e=>e.step==='draft-views' && e.partialViews) &&
    effects.some(e=>e.imageFailure==='503') &&
    effects.every(e=>e.status==='settled' && e.inputDigest===s.inputDigest && e.sourceId===j.sourceId &&
      !e.feeId && !e.providerRef && !e.createdOpId && (!e.imageFailure || e.imageFailure==='503')) &&
    !all.some(e=>['unknown','submitted','intent'].includes(e.status));
}

// Part design and a 2x2 sheet do not leave a front-view draft. A settled
// refusal can be retried without losing an image, but a missing output or
// a partially successful set is not proof that nothing was generated.
function refusedCliImages(s,op,{explicit=false}={}) {
  if (!op?.closed || s.track!=='cli' || (s.meter.imageApi?.limitMicros??s.meter.limit.maxCostMicros)!==0) return false;
  const all=Object.values(s.externalEffects);
  if (all.some(e=>['unknown','submitted','intent'].includes(e.status))) return false;
  const failed=op.jobs.filter(j=>j.status==='failed');
  const reasons=explicit ? ['503','429','quota',...imageStops] : ['503'];
  return failed.length>0 && failed.every(j=>{
    if (j.kind!=='produce' || j.errorCode!=='PROVIDER_UNAVAILABLE' || j.epoch!==s.epoch ||
        j.headId || j.viewEdit || !['part_design','part_views'].includes(j.stage) ||
        j.sourceId!==(s.bindings[j.dependencies.at(-1)]??s.activeBomId)) return false;
    const effects=all.filter(e=>e.jobId===j.jobId);
    return effects.length>0 && effects.every(e=>/^image_cli-\d+$/.test(e.step) && reasons.includes(e.imageFailure) &&
      e.status==='settled' && e.inputDigest===s.inputDigest && e.sourceId===j.sourceId &&
      !e.feeId && !e.providerRef && !e.createdOpId);
  });
}

function retryableCliImages(s,op) {
  return partialCliViews(s,op) || refusedCliImages(s,op);
}

// A rejected projection has no checkpoint yet. Only trust the last settled
// inspection for this branch and expose its role and issue codes, never prose.
function draftRejectionEffect(s,job) {
  if (job?.kind!=='produce' || job.stage!=='whole_views' || job.headId || job.status!=='failed' ||
      job.errorCode!=='QUALITY_FAILED' || job.sourceId!==s.activeBomId ||
      s.branches['root:whole_views']?.jobIds.at(-1)!==job.jobId) return;
  const effects=Object.values(s.externalEffects).filter(e=>e.jobId===job.jobId);
  const pinned=e=>e?.status==='settled' && e.inputDigest===s.inputDigest && e.sourceId===job.sourceId &&
    validDigest(e.resultDigest) && e.rejection;
  const geometry=effects.find(e=>(e.step==='draft-views' || e.step==='view-geometry') && pinned(e));
  const last=geometry??effects.filter(e=>/^review-\d+$/.test(e.step))
    .sort((a,b)=>Number(b.step.slice(7))-Number(a.step.slice(7)))[0];
  if (pinned(last)) return last;
}

const draftFailure=(s,job)=>draftRejectionEffect(s,job)?.rejection;

function measuredRepair(s,job) {
  const key='root:whole_views',base=job?.reuseViews;
  return job?.auditRedraw && !job.viewEdit?.redrawBoxes && !s.stageEdits?.[key] && !s.forkScope &&
    base?.id && base.id===s.bindings[key] && base.digest===s.heads[base.id]?.digest &&
    s.audits[base.id]==='failed' && validDigest(s.auditRefs?.[base.id]) &&
    draftRejectionEffect(s,job)?.repairSet===true;
}

function rejectedDraft(s) {
  const op=decisionOperation(s);
  if (op?.closed && op.jobs.length===1 && draftFailure(s,op.jobs[0])) return op.jobs[0];
}

// A draft rejected before its first checkpoint never reaches observeProgress.
// Count one final verdict per production job. Changed strategy text is
// not a new input. New inputs or edited checkpoints clear the branch.
function recordDraftRejection(s,job,{view,issues}) {
  const branch=s.branches[stageKey(job.partId,job.stage)];
  const effect=draftRejectionEffect(s,job);
  const keys=effect.issueKeys??viewIssueKeys(issues.map(area=>({role:view,area})),[view]);
  // A front-only check cannot clear other directions. A geometry gate may
  // flag multiple faces but only the chosen repair contributes a new count.
  const preserve=/^review-\d+$/.test(effect.step) ? job.roles : effect.rejectedRoles;
  const counts=viewRejectionCounts(branch.draftRejections?.counts,keys,preserve);
  const attempts=Math.max(1,...keys.map(key=>counts[key]));
  branch.draftRejections={counts,view,attempts};
  if (attempts>=3) return {view,issues,attempts};
}

// An old CLI builder could hit the image fee gate after claiming a job but
// before dispatch. Keep the job, time and all usage charges. Release only
// that production attempt, once, and never infer "unsent" from a timeout.
function releaseUnsentAttempt(s,job) {
  if (job.kind!=='produce' || job.status!=='failed' || job.errorCode!=='APPROVAL_REQUIRED' ||
      job.headId || job.attemptReleased || !['whole_views','part_design','part_views'].includes(job.stage) ||
      s.reservations[job.jobId] || Object.values(s.externalEffects).some(e=>e.jobId===job.jobId)) return false;
  const {key,used}=stageAttempts(s,job);
  if (!used || !s.branches[key]?.jobIds.includes(job.jobId)) return false;
  s.meter.used.attempts[key]--;
  job.attemptReleased=true;
  return true;
}

export function automaticInstructions(s,fullBuild=true) {
  const parallel=s.plan?.partIds?.length>1 && !s.policy?.confirmEachStage && !s.forkScope &&
    s.plan.partIds.every(id=>s.plan.routes?.[id]?.every(stage=>!tripoStages.includes(stage)));
  const landmarks=' Keep the requested part count. Even inside a single part, describe small defining assemblies from the artwork: centre shape, attached pairs, separate rear fittings, axes and material colors. Distinguish surface patterns from physical panels. Describe uncertain hardware by visible shape instead of guessing its function.';
  const common='Host advances approved stages, independent audits and final delivery. Never retry an uncertain external operation.'+
    (s.settings?.deliveryMode==='assembled_clay'?
      ' Deliver assembled clay. For a complete build use target final. All part routes end at clay, including mirrors. The host requires assembly for multiple parts and a separate final review. No painting, material or Tripo stages.':'')+
    (!s.plan?landmarks:'')+
    (parallel ?
      ' For delegated part work, include all eligible independent parts within the authorized scope, even across stages. Prefer next_milestone with room for independent reviews in maxJobs. Preserve explicit one_stage or part restrictions. Repair only affected parts. Do not pause the whole task for an isolated failure while independent work is ready. Respect user pauses, approval gates, budgets and unresolved external effects.':'')+
    ' The host pauses a view branch on the third report of the same structural issue while that view remains rejected. Other issues on that view count separately. Passing a view clears its counts. Repair newly identified issues on the affected views, even when the total number of affected directions stays the same. The host records noncritical findings for 3D review. Prioritize eligible independent parts. Keep held or exhausted branches paused. Do not repeat a dispatch or change the plan to bypass a stop.'+
    (s.meter?.continuous?' Continuous modeling is enabled. Keep budget.limit unchanged in the plan. Cost, Tripo, concurrency and approval limits still apply.':'');
  if (!fullBuild && !s.plan) return {instruction:'Answer questions directly. Use analysis_only for requests to review a proposal first. '+
    'For production, inspect the references and call master_plan with proposedBom, bomConfirmation auto and the supplied budget. '+
    'For 3D production set wholeViews to required. For a complete build include all parts and target final. The host handles stage confirmation when enabled. '+common};
  if (!s.plan) return {instruction:'Inspect the primary reference, any part mask and required ruler. Call master_plan with proposedBom, all parts (omit partIds), target final, wholeViews required, intent production, bomConfirmation auto and the supplied budget unchanged. '+common};
  if (!repairDecision(s))
    return {instruction:'Continue the existing plan within its budget and allowed actions. Respect any approval gates. '+common};
  const failed=failedRepairHeads(s);
  const failedParts=failed.map(({stage,partId,id})=>({stage,partId:partId??null,id}));
  const mirrors=failed.flatMap(h=>{
    const p=s.bom?.parts.find(p=>p.id===h.partId);
    const source=p?.mirrorOf && boundHead(s,p.mirrorOf,h.stage);
    return source ? [{partId:h.partId,stage:h.stage,sourcePart:p.mirrorOf,sourceId:source.id,axis:p.mirrorAxis??'x'}] : [];
  });
  const reviewIssues=failed.flatMap(({id,hardVeto,stage,partId})=>{
    const quality=s.details?.[id]?.quality;
    if (quality?.scores && validDigest(s.auditRefs?.[id])) return [{id,stage,partId:partId??null,scores:quality.scores}];
    if (!hardVeto || !quality?.hardVeto || !Array.isArray(quality.issues) || !validDigest(s.auditRefs?.[id])) return [];
    const issues=viewAuditIssues.filter(code=>quality.issues.includes(code));
    return issues.length?[{id,stage,partId:partId??null,issues}]:[];
  });
  const draft=rejectedDraft(s);
  if (draft) reviewIssues.push({jobId:draft.jobId,stage:draft.stage,partId:null,...draftFailure(s,draft)});
  const material=failed.filter(h=>h.stage==='material').map(({partId,id})=>{
    const previous=s.details?.[id]?.receipt?.materialSettings;
    return {partId,baseId:id,...(previous && {previous})};
  });
  if (material.length) return {material,failedParts,reviewIssues,instruction:'Review the failed material using reviewIssues and the supplied preview images. Keep approved paint and geometry. '+
    'For additional checkpoint details call master_inspect with kind checkpoint, id set to the baseId, include ["quality","receipt"]. '+
    'Never open a checkpoint ID, a resource hash or a path from a tool response as a local file. '+
    'To adjust surface response call master_revise with kind strategy, stage material, partIds [one affected part], its current baseId, '+
    'materialSettings (roughness, specular, metallic in 0..1), brief and reason. Change only relevant values and preserve the others. '+
    'Revise each affected part separately using the latest revision, then call master_advance once with the last revision and planId, without the previous decisionId. '+
    'An unchanged shader cannot fix a rejected render. Pause if the problem needs a different upstream edit. '+common};
  return {failedParts,reviewIssues,...(mirrors.length && {mirrors}),instruction:'The existing plan failed a quality check. Use the decision evidence and any verified review issues to correct the failed stage within budget. Keep approved work on other branches. '+
    (mirrors.length?'A mirror with an unchanged source and axis cannot be rebuilt to retry its score. Check handedness, attachment and reference evidence first. Only edit the approved source if a shared geometric defect is confirmed. Otherwise keep it and report the unresolved mirror issue. ':'')+
    (failed.some(h=>h.stage==='clay')?'For local geometry corrections inspect the receipt for measured mesh names and previous operations. Prefer a scoped geometryEdits patch on the source part. Preserve approved views and unrelated features. ':'')+
    (draft?.viewEdit?'An edit is locked. Do not repeat a failed edit. Respect user scope and pause if the defective view cannot be changed within that scope. ':
      'For a normal view repair omit baseId and viewEdit. The host targets the verified defects. ')+
    'Use master_revise with kind strategy, the affected stage and part if applicable, a specific new brief and a reason. If accepted and allowed, in the same turn call master_advance with the returned revision and planId, omitting the old decisionId. Keep the existing BOM and require independent review. '+common};
}

function opView(op) {
  if (!op) return null;
  const {operationId,state,headIds,errorCode,exportId}=op;
  return {operationId,state,headIds,...(errorCode && {errorCode}),...(exportId && {exportId})};
}
function stableEvidence(value) {
  if (Array.isArray(value)) return value.map(stableEvidence);
  if (!value || typeof value!=='object') return value;
  if (value.blobId && value.sha256) return {sha256:value.sha256};
  return Object.fromEntries(Object.entries(value).map(([k,v])=>[k,stableEvidence(v)]));
}
function evidenceRecord(s,evidence) {
  return {taskId:s.taskId,inputVersion:s.inputVersion,inputDigest:s.inputDigest,semanticDigest:s.semanticDigest,
    planId:s.planId,planDigest:s.planDigest,bomId:s.activeBomId,bindings:s.bindings,selected:s.selected,
    audits:s.audits,strategies:s.strategies,policyDigest:s.policyDigest,evidence:stableEvidence(evidence)};
}
const evidenceDigest=(s,evidence)=>digest(evidenceRecord(s,evidence));
function stageHead(s,partId) { return s.heads[s.selected[partId || 'root']] || null; }

// Bootstrap recovery without opening (or initializing) an agent workspace.
// The controller reacquires the lease and matches the entire durable intent.
export async function recoverProjectPublication(file,projectId) {
  const projectDir=path.dirname(file);
  const pending=await pendingPublication(projectDir,file);
  if (!pending) return false;
  if (pending.taskId) {
    const controller=createMasterController({projectDir,projectId,taskId:pending.taskId,existingOnly:true});
    await controller.recover({publicationOnly:true});
  }
  assertProjectWritable(projectDir);
  return true;
}

export function createMasterController(options) {
  const {projectDir,projectId,taskId,settings={},policy={},uuid=randomUUID,now=Date.now,
    inputs=[],executors={},skills=[],authorize=()=>true}=options;
  const registry=options.skillStore??createProjectSkills({projectDir,projectId,projectGroupId:options.projectGroupId,now});
  const automatic=policy.automaticProduction===true && (policy.deliveryAuthorized===true || policy.confirmEachStage===true);
  // Chat may delegate a limited production target without opting into a full build.
  const autoAdvance=automatic || policy.autoAdvance===true;
  const confirmEachStage=policy.confirmEachStage===true;
  const hostWake=Symbol('production wake');
  const catalog=()=>[...registry.catalog(),...skills].filter(item=>
    !item.stage || item.stage.some(stage=>stage!=='rigging' && stage!=='motion'));
  const feedback=(s,data)=>{
    try { registry.feedback(s.plan?.constraints?.groupId,s.skillVersions,data); }
    catch (error) { options.onSkillError?.(error); }
  };
  const inputScope={role:'scheduler',epoch:0,inputVersion:options.inputVersion ?? uuid()};
  const refs=createInputTurn(inputs,inputScope,{vision:{tested:false}}).inputs;
  const ledger=createMasterLedger({...options,inputs:refs,inputVersion:inputScope.inputVersion});
  const media=new Map(),running=new Map(),turns=new Map(),exportsPending=new Set();
  const previews=options.previewStore ?? createPreviewStore({now});
  const uiScope=s=>({projectId,taskId,epoch:s.epoch,inputVersion:s.inputVersion,role:'scheduler',ui:true});
  let currentInputs=inputs;
  let exportTail=Promise.resolve();
  const workspace=s=>path.join(projectDir,'work','blender-agent',s.workspaceKey);
  const schedule={uuid,estimateJob:options.estimateJob,projectDigest:options.projectDigest,wholeRoles:options.wholeRoles};
  let retired=false;
  function auth(ctx,s,trusted=false) {
    ctx?.checkAuthorization?.();
    guard(!retired,'STALE_EPOCH');
    guard(ctx && ctx.projectId===projectId && ctx.taskId===taskId,'SCOPE_DENIED');
    guard(ctx.epoch===s.epoch,'STALE_EPOCH');
    guard((ctx.expiresAt===undefined || Date.parse(ctx.expiresAt)>now()) && authorize(ctx,s)===true,'FORBIDDEN');
    if (trusted) guard(ctx.trusted===true && ['ui','host'].includes(ctx.source),'FORBIDDEN');
    else guard(ctx.role==='scheduler' && id(ctx.turnId),'FORBIDDEN');
  }
  function scope(ctx,action,a) {
    guard((ctx.allowedActions || MASTER_ACTIONS).includes(action),'SCOPE_DENIED');
    const keys=[a.partId,...(a.partIds || []),a.inputId,a.id,a.operationId,a.decisionId,a.checkpointId,a.kind==='strategy' && a.baseId,
      ...(a.ids || []),...(a.evidenceIds || [])].filter(Boolean);
    guard(!ctx.allowedIds || subset(keys,ctx.allowedIds),'SCOPE_DENIED');
  }
  function gate(s,kind,question,decision=s.pendingDecision) {
    const g={gateId:uuid(),kind,decisionId:decision?.decisionId ?? null,
      evidenceDigest:decision?.evidenceDigest ?? digest([s.inputVersion,s.observedDigest]),question};
    s.gates.push(g);
    s.userGate=s.gates[0];
    if (!s.pauseMode) s.state='WAITING_USER';
    return g;
  }
  // The host can lower or restore its cap at any time. Never write it into
  // the ledger, where a plan may only tighten the original task budget.
  async function effectiveMeter(s) {
    const cap=await options.liveCostLimit?.();
    const {limit,used,reserved,imageApi}=s.meter;
    if (cap==null && !imageApi) return s.meter;
    guard(cap==null || Number.isSafeInteger(cap) && cap>=0,'BUDGET_EXHAUSTED');
    // Both pools share the live host cap, but cannot borrow from one another.
    const host=cap??Infinity,imageSpend=imageApi?imageApi.usedMicros+imageApi.reservedMicros:0;
    const maxCostMicros=Math.min(limit.maxCostMicros,Math.max(0,host-imageSpend));
    const availableMicros=imageApi && Math.max(0,Math.min(imageApi.limitMicros,
      host-used.costMicros-reserved.costMicros)-imageSpend);
    return {...s.meter,limit:{...limit,maxCostMicros},...(imageApi && {imageApi:{...imageApi,availableMicros}})};
  }
  async function remainingCost(s) {
    const {used,reserved,limit}=await effectiveMeter(s);
    return Math.max(0,limit.maxCostMicros-used.costMicros-reserved.costMicros);
  }
  async function modelUpperBound(s) {
    const bound=options.modelUpperBound?.(s);
    return {tokens:Math.min(bound?.tokens??Infinity,remainingQuota(s.meter,'tokens')),
      costMicros:Math.min(bound?.costMicros??Infinity,await remainingCost(s))};
  }
  function maySpend(s,costMicros) {
    return !costMicros || policy.feeAuthorized===true || options.defaultApiFees===true ||
      s.feeApproval && Date.parse(s.feeApproval.expiresAt)>now() &&
      s.meter.used.costMicros+s.meter.reserved.costMicros+costMicros<=s.feeApproval.maxCostMicros;
  }
  // A task's spending ceiling alone does not authorize an API image. Recheck
  // before each view, since other jobs can consume the remaining allowance.
  async function imagePolicy(s) {
    if (s.meter.imageApi)
      return (await effectiveMeter(s)).imageApi.availableMicros>=imageFeeMicros?{}:{cliOnly:true};
    if (await remainingCost(s)<imageFeeMicros) return {cliOnly:true};
    return maySpend(s,imageFeeMicros)?{}:{requireFeeApproval:true};
  }
  async function checkedBatch(op,jobs,imageOptions) {
    try {
      await options.checkDispatch(jobs,imageOptions);
      return jobs;
    } catch (error) {
      // A missing image channel must not strand approved geometry inputs.
      // Recheck the smaller batch and never include a paid image fallback.
      if (!op.pipeline || !['APPROVAL_REQUIRED','BUDGET_EXHAUSTED','PROVIDER_UNAVAILABLE'].includes(error.code))
        throw error;
      const ready=jobs.filter(j=>j.kind==='audit_only' || j.stage==='clay');
      if (!ready.length || ready.length===jobs.length) throw error;
      await options.checkDispatch(ready,imageOptions);
      op.until='one_stage';
      return ready;
    }
  }
  function attemptInfo(s,job) {
    const {stage,partId,kind}=job;
    const {used,limit}=stageAttempts(s,job,settings,options.stageLimit?.(job));
    return {stage,partId,kind,used,limit};
  }
  // Keep the paid/work counters intact. A user changing the actual input
  // or a pinned view starts a new version for just its dependent views.
  // Retry, resume, strategy changes and automatic edits keep issue history.
  function beginViewVersion(s,partId=null,keepBound=false) {
    const keys=partId ? [stageKey(partId,'part_views')] :
      [stageKey(null,'whole_views'),...(s.bom?.parts??[]).map(p=>stageKey(p.id,'part_views')),
        ...(s.retiredParts??[]).map(id=>stageKey(id,'part_views'))];
    for (const key of keys) {
      if (keepBound && s.bindings[key]) continue;
      delete s.progress[key];
      delete s.branches[key];
    }
    // Dismissing the old decision clears its reasons, but the pause outlives
    // that decision. Offer Resume only if the affected stage has room again.
    const stopped=s.pauseStageBudget;
    if (s.pauseBudgetIssue==='stage' && stopped?.kind==='produce' &&
        keys.includes(stageKey(stopped.partId,stopped.stage))) {
      const next=attemptInfo(s,stopped);
      if (next.used<next.limit) s.pauseBudgetIssue=s.pauseStageBudget=null;
    }
  }
  function repairBlock(s,stage,targets) {
    // A new set also needs a separate audit before it can be accepted.
    for (const partId of targets) for (const kind of ['produce','audit_only']) {
      const info=attemptInfo(s,{stage,partId,kind});
      if (info.used>=info.limit) return info;
    }
  }
  // beforeClaim still verifies the receipt, review, parent, input and pixel
  // locks against disk. A verified new conflict can move to a different
  // face. observeProgress stops repeated failures before another dispatch.
  function targetedViewRepair(s) {
    const op=decisionOperation(s);
    if (!op?.closed) return false;
    const failed=op.jobs.filter(j=>j.status==='failed');
    if (!failed.length) return false;
    const jobs=Object.values(s.operations).flatMap(o=>o.jobs??[]);
    return failed.every(j=>{
      const {stage,partId,sourceId:id}=j;
      const key=stageKey(partId,stage),quality=s.details?.[id]?.quality;
      if (j.kind!=='audit_only' || j.errorCode!=='QUALITY_FAILED' || j.headId!==id ||
          !['whole_views','part_views'].includes(stage) || s.stageEdits?.[key] ||
          s.bindings[key]!==id || s.audits[id]!=='failed' || !s.heads[id]?.hardVeto ||
          !validDigest(s.auditRefs?.[id]) || !quality?.hardVeto || !Array.isArray(quality.repairViews) ||
          !quality.repairViews.length || repairBlock(s,stage,[partId])) return false;
      const producer=jobs.find(x=>x.kind==='produce' && x.headId===id && x.stage===stage && x.partId===partId);
      if (!producer) return false;
      if (!producer.viewEdit && !producer.reuseViews) return true;
      const group=s.progress[key];
      return producer.auditRedraw && producer.reuseViews && producer.viewEdit?.redrawViews?.length &&
        !group?.blocked && group?.stale<2 && Object.keys(group.issueCounts??{}).length>0;
    });
  }
  function stageBudget(s) {
    if (!s.pendingReasons?.includes('BUDGET_EXHAUSTED')) return;
    const blocked=decisionOperation(s)?.jobs.find(j=>j.budgetIssue==='stage');
    if (!blocked) {
      const prior=s.pauseBudgetIssue==='stage' && s.pauseStageBudget;
      if (!prior) return;
      const {viewRoundsExhausted,...details}=prior;
      return {...details,...attemptInfo(s,prior)};
    }
    const info=attemptInfo(s,blocked);
    const key=stageKey(info.partId,info.stage);
    const id=s.branches[key]?.jobIds.at(-1);
    const prior=id && Object.values(s.operations).flatMap(op=>op.jobs??[]).find(j=>j.jobId===id);
    if (prior?.errorCode && prior.errorCode!=='BUDGET_EXHAUSTED') info.lastError=prior.errorCode;
    const review=draftFailure(s,prior);
    // Older failed claims retained the pinned draft on the unstarted job.
    const defect=blocked.reviewedDraft?.id==='refine-'+id && blocked.reviewedDraft.defects?.[0];
    if (review) Object.assign(info,{view:review.view,area:review.issues[0]});
    else if (defect && blocked.roles?.includes(defect.role) && viewAuditIssues.includes(defect.area))
      Object.assign(info,{view:defect.role,area:defect.area});
    return info;
  }
  function stageExhausted(s,info=stageBudget(s)) {
    return info ? info.used>=info.limit : s.pauseBudgetIssue==='stage';
  }
  function taskBudgetBlocked(s) {
    if (exceedsWorkerLimits(s.meter)) return true;
    const left=remainingQuota(s.meter,'jobs');
    // Older repair pauses recorded only the minimum for a single replacement.
    if (s.pauseBudgetIssue==='task' && left<(s.pauseRequiredJobs??2)) return true;
    if (s.state!=='PAUSED' || !s.pendingReasons?.includes('BUDGET_EXHAUSTED')) return false;
    // Every handoff consumes a tool call. Publication of an already verified
    // candidate does not start another job or need another worker lease.
    return remainingQuota(s.meter,'toolCalls')<=0 || (s.pendingDecision?.evidence?.phase!=='publish' &&
      (left<=0 || remainingQuota(s.meter,'activeMs')<=0));
  }
  function pauseForRepair(s,events,exhausted,required) {
    pause(s,'drain',events);
    s.pendingReasons=['BUDGET_EXHAUSTED'];
    s.pauseBudgetIssue=exhausted?'stage':'task';
    s.pauseStageBudget=exhausted??null;
    s.pauseRequiredJobs=exhausted?null:required;
  }
  function unattendedDecision(s) {
    const d=s.pendingDecision;
    const supported=['whole_views','part_views'].includes(s.target) || s.target==='final' &&
      (s.track==='cli' || d?.evidence?.heads?.some(h=>h.stage==='part_views') ||
        decisionOperation(s)?.jobs.some(failedPartSheet));
    if (!autoAdvance || !supported || s.intent!=='production' ||
        s.state!=='DECISION' || s.activeOperationId || s.forkScope || s.pauseMode || s.userGate ||
        s.inputDigest!==s.observedDigest || !d || d.requiresUser || !['BATCH_EXCEPTION','STALE'].includes(d.kind) ||
        s.wakeQueue.some(w=>w.status!=='consumed') ||
        Object.values(s.externalEffects).some(e=>['unknown','submitted','intent'].includes(e.status))) return false;
    const last=s.wakeQueue.at(-1);
    return last?.scope==='production' && last.decisionId===d.decisionId && s.turns[last.turnId]?.ended &&
      d.reasons.some(code=>['PROVIDER_UNAVAILABLE','RUNTIME_INCOMPATIBLE','INVALID_REQUEST','QUALITY_FAILED','NO_PROGRESS'].includes(code));
  }
  function handoff(tx,evidence,reasons,events,operationId=null) {
    const {s}=tx;
    const affected=evidence.kind==='BOM_READY' ? evidence.parts.map(p=>p.id) : evidence.affected ||
      evidence.failed || (evidence.partId ? [evidence.partId] : s.plan?.partIds || []);
    const allowed=['inspect','revise','pause'];
    if (evidence.phase==='publish') allowed.push('verify');
    else if (evidence.kind!=='STALE' && evidence.gatePassed!==false && s.target!=='bom' &&
      !(evidence.kind==='WHOLE_VIEWS_READY' && s.target==='whole_views')) allowed.push('advance');
    if (evidence.kind==='STALE') allowed.push('select');
    const decision={decisionId:uuid(),kind:evidence.kind,evidenceDigest:evidenceDigest(s,evidence),
      evidence,affected,reasons,allowed,requiresUser:false};
    s.pendingDecision=decision;
    s.decisions[decision.decisionId]=decision;
    s.pendingReasons=reasons;
    if (!s.pauseMode && s.state!=='RECOVERING') s.state='DECISION';
    if (evidence.requiresConfirmation) {
      for (const reason of s.confirmationReasons) gate(s,reason.kind,reason.question);
    }
    if (confirmEachStage && allowed.includes('advance') &&
        ['STAGE_READY','WHOLE_VIEWS_READY','DELIVERY_READY'].includes(evidence.kind))
      gate(s,'stage','本阶段已通过审核，确认继续？');
    if (evidence.phase==='publish' && (confirmEachStage || !policy.deliveryAuthorized || options.requireUserDelivery)) gate(s,'delivery','确认发布当前交付候选？');
    if (s.state!=='RECOVERING' && evidence.kind==='TRIPO_BLOCKED' && (evidence.mayCharge || evidence.login==='required')) gate(s,'fee','请核验远端状态和费用授权。');
    decision.requiresUser=!!s.userGate;
    const ref=tx.put(evidenceRecord(s,evidence));
    events.push({type:'MilestoneReached',decisionId:decision.decisionId,kind:decision.kind,ref});
    return {decisionId:decision.decisionId,operationId};
  }
  function dismiss(s,events) {
    const decisionId=s.pendingDecision?.decisionId;
    if (decisionId) {
      for (const w of s.wakeQueue) if (w.status==='pending' && w.decisionId===decisionId) consumeWake(s,events,w,'handled');
    }
    s.pendingDecision=null;
    s.pendingReasons=[];
  }
  function gateBom(tx,events) {
    const {s}=tx;
    const {intent,bomConfirmation,routes}=s.plan;
    const parts=s.bom.parts.map(p=>({...p,route:routes[p.id]}));
    const stages=parts.filter(p=>s.plan.partIds.includes(p.id)).flatMap(p=>p.route.filter(k=>!boundHead(s,p.id,k)?.passed));
    if (s.plan.wholeViews==='required' && !boundHead(s,null,'whole_views')?.passed) stages.push('whole_views');
    const final=s.target==='final' || s.plan.requireFinal;
    const finishCount=Number((!!final || s.target==='assembly') && s.plan.partIds.length>1 && !boundHead(s,null,'assembly')?.passed)
      + Number(!!final && !boundHead(s,null,'final')?.passed);
    const quote=options.estimatePlan?.(s.plan) ?? {...estimateProduction(stages,!!options.verifyJob,finishCount,options.wholeRoles),
      tripoCalls:parts.filter(p=>!p.mirrorOf && s.plan.partIds.includes(p.id))
        .flatMap(p=>p.route.filter(k=>!boundHead(s,p.id,k)?.passed))
        .flatMap(k=>tripoSteps(k,s.settings)).length,
    };
    const estimate={...quote,costMicros:quote.costMicros??(quote.tripoCalls || policy.paidSteps?s.meter.limit.maxCostMicros:0)};
    guard(Number.isSafeInteger(estimate.costMicros) && estimate.costMicros>=0,'INVALID_REQUEST');
    const ambiguities=options.ambiguities?.(s.bom) || policy.ambiguities || [];
    const feeAuthorized=(!estimate.tripoCalls && !estimate.costMicros && !policy.paidSteps) || policy.feeAuthorized===true;
    const reasons=[];
    if (!s.meter.continuous) {
      estimate.availableJobs=Math.max(0,remainingQuota(s.meter,'jobs'));
      estimate.jobsShortfall=Math.max(0,estimate.jobs-estimate.availableJobs);
    }
    if (!(s.startApproved && s.productionApprovedBom===s.activeBomId && intent==='production') &&
        (confirmEachStage || s.reviewRequested || settings.confirmBeforeProduction || policy.confirmBeforeProduction || intent==='analysis_only' ||
         bomConfirmation==='required' || policy.userRequestedReview))
      reasons.push({kind:'production',question:'确认当前拆件方案并开始生产？'});
    if (ambiguities.length || policy.unresolvedAmbiguity) reasons.push({kind:'clarify',question:'请先澄清拆件歧义。'});
    if (!feeAuthorized) reasons.push({kind:'fee',question:'确认本次方案的费用上限？'});
    s.confirmationReasons=reasons;
    return handoff(tx,{kind:'BOM_READY',bomId:s.activeBomId,parts,units:'m',
      ...(s.bom.dimensions && {dimensions:s.bom.dimensions}),summary:s.bom.summary,ambiguities,estimate,
      requiresConfirmation:reasons.length>0},reasons.length?['APPROVAL_REQUIRED']:[],events);
  }
  function planFor(a,parts,routeSettings=settings,s) {
    const ids=parts.map(p=>p.id),partIds=a.partIds || ids;
    if (parts.length && routeSettings.parts && !s?.forkScope) {
      guard(parts.length===routeSettings.parts,'CONSTRAINT_CONFLICT');
      if (a.target==='final') guard(partIds.length===parts.length,'CONSTRAINT_CONFLICT');
    }
    guard(!a.partIds || subset(a.partIds,ids),'ROUTE_INVALID');
    guard(a.wholeViews!=='skip' || (policy.allowSkip!==false && a.target!=='whole_views'),'ROUTE_INVALID');
    if (policy.requiredWholeRoles && !s?.forkScope && a.intent==='production' &&
        !['bom','part_design','part_views'].includes(a.target)) guard(a.wholeViews==='required','ROUTE_INVALID');
    const routes=Object.fromEntries(parts.map(p=>{
      let route=partStageSequence(p,routeSettings);
      if (['bom','whole_views'].includes(a.target)) route=[];
      else if (!['assembly','final'].includes(a.target)) {
        guard(!partIds.includes(p.id) || route.includes(a.target),'ROUTE_INVALID');
        route=route.slice(0,route.indexOf(a.target)+1);
      }
      if (p.mirrorOf && route.some(k=>MESH_STAGES.includes(k))) route=route.filter(k=>MESH_STAGES.includes(k));
      return [p.id,route];
    }));
    guard(!parts.length || a.target!=='assembly' || (partIds.length===parts.length && parts.length>1),'ROUTE_INVALID');
    guard(!parts.some(p=>partIds.includes(p.id) && p.mirrorOf && !partIds.includes(p.mirrorOf)),'ROUTE_INVALID');
    const {proposedBom,...plan}=a;
    const compiled={...plan,partIds,routes,allParts:!a.partIds,
      ...(routeSettings.deliveryMode && {deliveryMode:routeSettings.deliveryMode})};
    if (parts.length && a.target==='final') guard(partIds.length===parts.length || partIds.length===1,'ROUTE_INVALID');
    if (!s?.forkScope && parts.length && !['bom','whole_views','part_design','part_views'].includes(a.target) &&
        (options.requireFinal || settings.requireFinal) && partIds.length===parts.length) compiled.requireFinal=true;
    const groupId=registry.current();
    const constraints=compileSkillConstraints({items:catalog(),groupId,plan:compiled,parts,
      reads:s?.skillReads??[],settings:{...registry.defaults?.(groupId),...routeSettings,assetCategory:options.assetCategory??routeSettings.assetCategory,
        proportionSpec:options.proportionSpec??routeSettings.proportionSpec}});
    delete compiled.constraints;
    if (constraints.groupId || constraints.skillVersions.length) compiled.constraints=constraints;
    guard(options.checkConstraints?.(compiled,parts)!==false,'CONSTRAINT_CONFLICT');
    return compiled;
  }
  async function checkBom(s) {
    if (!s.activeBomId) return;
    try {
      const receipt=await artifactCheckpoint(workspace(s),s.activeBomId);
      guard(receipt.sha256===s.bom.sha256);
    } catch { guard(false,'ARTIFACT_CORRUPT'); }
  }
  async function writeBom(tx,request,meta,manifest) {
    const {s,commit}=tx, key=request.idempotencyKey, parent=s.activeBomId;
    let intent=s.idempotency[key];
    if (!intent) {
      intent=s.idempotency[key]={requestDigest:meta.requestDigest,operationId:uuid(),preallocatedId:uuid(),
        replyRef:null,commitSeq:s.lastSeq+1};
      tx.pendingDir(intent.operationId);
      commit('ArtifactIntent',false,{...meta,operationId:intent.operationId});
    }
    const dir=workspace(s), preallocatedId=intent.preallocatedId;
    await fs.mkdir(dir,{recursive:true});
    let receipt;
    try {
      try { await fs.lstat(path.join(dir,preallocatedId)); }
      catch (e) {
        if (e.code!=='ENOENT') throw e;
        // Private P0a directories predate shared workspace registration and
        // are covered by the exclusive project lease.
        const write=()=>recordArtifact(dir,taskId,manifest,{preallocatedId,parent});
        if (s.workspaceKey===s.inputDigest) await write();
        else await withTargets(tx.projectTx,[dir],[],write);
      }
      receipt=await artifactCheckpoint(dir,preallocatedId);
      guard(receipt.createdBy===taskId && receipt.parent===parent &&
        digest(validateArtifactMetadata(receipt))===digest(validateArtifactMetadata({...manifest,parent})));
    } catch { guard(false,'ARTIFACT_CORRUPT'); }
    s.bom=receipt;
    s.baseId=parent;
    s.activeBomId=receipt.id;
    // The ledger patches top-level values. A deletion would replay the old
    // rectangle locks against the new BOM on the next transaction.
    if (s.stageEdits) s.stageEdits={};
    s.feeApproval=null;
    s.productionApprovedBom=null;
    s.deliveryApproval=null;
    s.rootPhase=null;
    s.heads[receipt.id]={id:receipt.id,stage:'bom',digest:receipt.sha256,passed:true};
    s.selected={root:receipt.id};
    s.bindings={};
  }
  function manifestFor(parts,dimensions,summary) {
    const manifest={stage:'bom',units:'m',parts,...(dimensions && {dimensions}),...(summary && {summary})};
    try {
      guard(parts.length>=1 && parts.length<=64 && parts.every(p=>p.surfaceType && p.name.trim() && (p.description===undefined || p.description.trim()) &&
        (p.mountBase===undefined || p.mountBase.trim())));
      validateArtifactMetadata(manifest);
    } catch { guard(false,'INVALID_REQUEST'); }
    return manifest;
  }
  function install(s,plan) {
    s.plan=plan;
    s.skillVersions=plan?.constraints?.skillVersions??[];
    s.planId=plan ? uuid() : null;
    s.planDigest=plan ? digest(plan) : null;
    s.target=plan?.target ?? null;
    s.intent=plan?.intent ?? null;
    s.bomConfirmation=plan?.bomConfirmation ?? null;
    s.state=s.pauseMode?'PAUSED':plan?'READY':'IDLE';
  }

  function preserveParentSkills(s,plan) {
    const prior=s.skillVersions??[],next=plan.constraints?.skillVersions??[];
    if (!Object.keys(s.bindings).length || digest(prior)===digest(next)) return;
    // A strategy edit may add experience. Changing validators, replacing
    // existing versions or switching groups requires a new plan and rebind.
    const includes=(list,ref)=>list.some(x=>x.skillId===ref.skillId && x.version===ref.version);
    const advice=catalog().filter(x=>x.kind!=='hard_constraint');
    guard((s.plan.constraints?.groupId??null)===(plan.constraints?.groupId??null) &&
      digest(s.plan.constraints?.limits??{})===digest(plan.constraints?.limits??{}) &&
      prior.every(v=>includes(next,v)) && next.every(v=>includes(prior,v) || includes(advice,v)),
      'CONSTRAINT_CONFLICT','skillVersions');
    const forVersions=digest(next),previous=digest(prior);
    for (const id of Object.values(s.bindings)) {
      if (!s.bindingProofs?.[id]) continue;
      const pin=s.bindingSkills?.[id];
      (s.bindingSkills??={})[id]={forVersions,versions:pin?.forVersions===previous?pin.versions:prior};
    }
  }

  // Rebuild only the active projection in dependency order, leaving old
  // receipts, audit pins and proofs attached to their original UUIDs.
  async function rebind(s,old) {
    const reused=[];
    s.bindings={};
    s.selected={root:s.activeBomId};
    const accept=async(part,stage)=>{
      const key=stageKey(part,stage), id=old[key], h=s.heads[id];
      if (!h?.passed || s.audits[id]!=='passed' || !options.verifyBinding) return false;
      s.bindings[key]=id;
      try {
        assertBindingProof(s,h);
        const verified=await options.verifyBinding(s,h);
        guard(verified?.production && verified.head.id===id,'LINEAGE_INVALID');
      } catch {
        delete s.bindings[key];
        return false;
      }
      s.selected[part || 'root']=id;
      reused.push(id);
      return true;
    };
    if (s.plan && (s.plan.wholeViews!=='required' || await accept(null,'whole_views'))) {
      for (const p of [...s.bom.parts].sort((a,b)=>Number(!!a.mirrorOf)-Number(!!b.mirrorOf))) {
        if (!s.plan.partIds.includes(p.id)) continue;
        for (const stage of s.plan.routes[p.id]) if (!await accept(p.id,stage)) break;
      }
      for (const k of ['assembly','final']) await accept(null,k);
    }
    // A timeout can leave no head. Its hold belongs to the old BOM too.
    for (const k of Object.keys(s.branches)) if (heldPartPin(s.branches[k]) && !s.bindings[k]) delete s.branches[k];
    for (const k of Object.keys(old)) if (!s.bindings[k]) {
      delete s.progress[k];
      delete s.branches[k];
    }
    return {reused,invalidated:Object.values(old).filter(id=>!reused.includes(id))};
  }
  function inspect(s,a,ctx) {
    const {kind}=a;
    if (kind==='input') {
      if (ctx.trusted && ctx.source==='ui') {
        const input=s.inputs.find(i=>i.inputId===a.inputId);
        const row=currentInputs.find(i=>i.inputId===a.inputId);
        guard(input && row,'NOT_FOUND');
        return {kind,input,preview:previews.issue(uiScope(s),input.inputId,row.bytes,input.sha256)};
      }
      const view=media.get(ctx.turnId);
      guard(view,'VISION_REQUIRED');
      const inPrompt=ctx.promptInputs?.indexOf(a.inputId)??-1;
      if (inPrompt>=0) {
        const input=view.inputs.find(i=>i.inputId===a.inputId);
        guard(input?.injected && view.inputVersion===s.inputVersion,'INPUT_CHANGED');
        return {kind,input,referenceInPrompt:inPrompt+1};
      }
      const {input,preview,block}=view.inspect(a.inputId);
      ctx.blocks?.push(block);
      return {kind,input,preview};
    }
    if (kind==='operation') {
      const op=byId(s.operations,a.operationId);
      return {kind,operation:opView(op),...(op.items && {items:op.items})};
    }
    if (kind==='milestone') {
      const decision=byId(s.decisions,a.decisionId);
      return {kind,decision,candidates:decision.evidence.candidates || []};
    }
    if (kind==='part') {
      const route=byId(s.plan?.routes || {},a.partId);
      return {kind,partId:a.partId,route,head:stageHead(s,a.partId),
        pending:route.filter(k=>!s.heads[s.bindings[stageKey(a.partId,k)]]?.passed),stale:stale(s,a.partId)};
    }
    const head=byId(s.heads,a.id);
    const detail=s.details?.[head.id];
    const data={kind,head,evidenceDigest:evidenceDigest(s,head)};
    for (const field of a.include || []) {
      if (field==='receipt') data.receipt=detail?.receipt ?? {id:a.id,stage:head.stage,...(head.partId && {partId:head.partId}),
        parent:a.id===s.activeBomId?s.bom.parent:null,resourceHashes:[]};
      if (field==='quality') data.quality=detail?.quality ?? {passed:head.passed,hardVeto:false,score:null,reasons:[]};
      if (field==='lineage') data.lineage=detail?.lineage ?? (a.id===s.activeBomId?s.bom.parents:[]);
      if (field==='previews') data.previews=[];
    }
    return data;
  }
  function allowedActions(s,ctx) {
    const allowed=terminal.includes(s.state) ? [...reads,'export'] :
      s.userGate || ['RUNNING','PAUSING'].includes(s.state) ? [...reads,'export','pause'] : MASTER_ACTIONS;
    return allowed.filter(k=>!ctx.allowedActions || ctx.allowedActions.includes(k));
  }
  async function status({s,entries},{afterSeq=0,limit=32},ctx) {
    const {events,nextSeq,hasMore}=eventPage(entries,afterSeq,limit);
    // Operations are serialized by UUID, not by time. Match the exact milestone.
    const failure=['BATCH_EXCEPTION','STALE'].includes(s.pendingDecision?.kind)
      ? entries.findLast(e=>e.decisionId===s.pendingDecision.decisionId && e.operationId) : null;
    const failed=failurePins(s.pendingDecision?.evidence)?decisionOperation(s):s.operations[failure?.operationId];
    const overLimit=taskBudgetBlocked(s);
    const activeJobs=s.operations[s.activeOperationId]?.jobs??[];
    const liveIds=new Set(activeJobs.filter(j=>j.status==='running').map(j=>j.jobId));
    const liveEffects=ctx.trusted && autoAdvance?Object.values(s.externalEffects).filter(e=>
      liveIds.has(e.jobId) && ['intent','submitted'].includes(e.status)):[];
    const imageActivity=liveEffects.filter(e=>imageRouteIds.includes(e.imageRoute) && Number.isFinite(e.imageStarted))
      .map(e=>({route:e.imageRoute,...(e.imageView && {view:e.imageView}),
        seconds:Math.max(0,Math.floor((now()-e.imageStarted)/1000))}));
    const stall=ctx.trusted && autoAdvance && s.state==='PAUSED' && s.pendingDecision?.evidence.draftStall;
    const camera=stall?.view==='front' && await options.frontCameraRetry?.(s);
    const progress=ctx.trusted && autoAdvance ? {
      stages:activeJobs.filter(j=>j.status==='running').map(({stage,kind,partId,viewChecks})=>({
        stage,kind,partId,...(kind==='audit_only' && viewChecks?.length && {viewChecks:viewChecks.length})})),
      ...(s.state==='DECISION' && !s.userGate && ['BATCH_EXCEPTION','STALE'].includes(s.pendingDecision?.kind) &&
        s.wakeQueue.some(w=>w.status==='claimed' && w.scope==='production' && w.decisionId===s.pendingDecision.decisionId &&
          s.activity.running.includes(w.turnId)) && {reviewingFailure:true}),
      queuedJobs:activeJobs.filter(j=>j.status==='queued').length,
      activeImages:liveEffects.filter(e=>/^image(?:_cli)?-\d+$/.test(e.step)).length,
      ...(imageActivity.length && {imageActivity}),
      activeReviews:liveEffects.filter(e=>/^review-\d+$/.test(e.step)).length,
      imageRequests:Object.values(s.externalEffects).filter(e=>
        /^image(?:_cli)?-\d+$/.test(e.step) && ['settled','failed'].includes(e.status)).length,
      ...(stall && {draftStall:camera?{...stall,camera:true}:stall}),
    } : null;
    let issue=null;
    if (overLimit) issue='task';
    else if (s.pendingReasons?.includes('BUDGET_EXHAUSTED')) {
      issue=s.pauseBudgetIssue ?? failed?.jobs.find(j=>j.budgetIssue)?.budgetIssue ?? null;
      if (!issue && Object.entries(s.meter.limit).some(([k,limit])=>{
        const name=k.slice(3,4).toLowerCase()+k.slice(4);
        return limit>0 && s.meter.used[name]>=limit && remainingQuota(s.meter,name)<=0;
      })) issue='task';
    }
    const attempts=stageBudget(s);
    const canResume=s.state==='PAUSED' && s.pauseMode && s.pauseGateId && !overLimit;
    const deferred=canResume && resumablePartPeers(s);
    const independentPartsOnly=!!deferred;
    // Display the old stop without applying it to the next claim. A genuine
    // repeated defect, unresolved effect or task limit keeps its own gate.
    const legacyViewLimit=canResume && autoAdvance && !s.forkScope && !s.userGate && !independentPartsOnly &&
      issue==='stage' && attempts?.limit===Infinity && attempts.used>=5 && !s.meter.continuous &&
      ['whole_views','part_views'].includes(attempts.stage) && !s.pendingReasons.includes('NO_PROGRESS') &&
      !blockingGroups(s).length && !Object.values(s.externalEffects).some(e=>['unknown','intent','submitted'].includes(e.status));
    const displayAttempts=legacyViewLimit?{...attempts,limit:5}:attempts;
    return {state:s.state,automaticProduction:automatic,autoAdvance,confirmEachStage,pendingReasons:s.pendingReasons,
      ...(ctx.trusted && {modelingSettings:masterModelingContext(s.settings,!!s.forkScope).modelingSettings}),
      ...(progress && {productionProgress:progress,budgetIssue:issue,...(displayAttempts && Number.isFinite(displayAttempts.limit) && {stageBudget:displayAttempts}),
        ...(issue==='task' && s.pauseRequiredJobs && {repairJobs:{required:s.pauseRequiredJobs,
          remaining:Math.max(0,remainingQuota(s.meter,'jobs'))}})}),
      blockedStages:[...heldPartJobs(s),...(deferred || (failed?.jobs??[]).filter(j=>j.status==='failed')),
        ...activeJobs.filter(j=>j.status==='failed' && s.operations[s.activeOperationId].pipeline && localPartFailure(j))].map(j=>{
        const imageFailure=imageFailureFor(s,j);
        const tokenOverrun=ctx.trusted && automatic && options.workerTrack==='cli' && j.kind==='produce' &&
          j.budgetIssue==='job' && j.upperBound?.tokens>0 && j.budgetOverrun?.tokens>0 &&
          Object.keys(j.budgetOverrun).length===1 && j.budgetOverrun.tokens;
        return {stage:j.stage,partId:j.partId,code:j.errorCode,...(imageFailure && {imageFailure}),
          ...(tokenOverrun && {tokenOverrun})};
      }),
      inputVersion:s.inputVersion,inputDigest:s.inputDigest,observedDigest:s.observedDigest,
      semanticDigest:s.semanticDigest,inputs:media.get(ctx.turnId)?.inputs || s.inputs,activeBomId:s.activeBomId,
      userGate:s.userGate,gates:s.gates,resumeGate:canResume && (!stageExhausted(s,attempts) || independentPartsOnly)
        ? {gateId:s.pauseGateId,kind:'resume',...(independentPartsOnly && {independentPartsOnly}),
        ...(legacyViewLimit && {legacyViewLimit:true}),
        decisionId:s.pendingDecision?.decisionId??null,evidenceDigest:s.pendingDecision?.evidenceDigest??s.inputDigest}:null,
      intent:s.intent,target:s.target,planId:s.planId,active:opView(s.operations[s.activeOperationId]),decision:s.pendingDecision,
      heads:[...new Set(Object.values(s.selected))].map(key=>s.heads[key]),stale:stale(s),budget:await effectiveMeter(s),
      allowed:allowedActions(s,ctx),events,nextSeq,
      hasMore,track:s.track,epoch:s.epoch};
  }
  function readAction(tx,ctx,{action,args:a}) {
    if (action==='status') return status(tx,a,ctx);
    if (action==='inspect') return inspect(tx.s,a,ctx);
    const items=catalog().filter(item=>!a.stage || item.stage.includes(a.stage));
    const summary=({skillId,version,title,stage})=>({skillId,version,title,stage});
    if (a.op==='list') return {op:'list',items:items.map(summary)};
    const found=items.find(i=>i.skillId===a.skillId && i.version===a.version);
    guard(found,'NOT_FOUND');
    const {s}=tx;
    if (found.kind!=='hard_constraint') {
      const reads=s.skillReads??=[];
      const seen=reads.filter(r=>r.turnId===ctx.turnId);
      if (!seen.some(r=>r.version===found.version)) {
        guard(seen.length<3,'SCOPE_DENIED');
        reads.push({skillId:found.skillId,version:found.version,turnId:ctx.turnId});
        tx.commit('SkillRead');
      }
    }
    return {op:'read',item:summary(found),content:found.body??found.content};
  }

  async function freezeExport(tx,a,meta) {
    const {s}=tx;
    guard(policy.allowExport,'FORBIDDEN');
    const opts=normalizeExportOptions(a);
    let rows;
    if (options.exportIndex) rows=(await options.exportIndex(s)).filter(r=>id(r.id) && validDigest(r.sha256) && MESH_STAGES.includes(r.stage) && r.intact);
    else {
      const ws=resolveWorkspace(projectId,s.inputVersion,tx.projectTx);
      guard(ws.inputDigest===s.inputDigest && ws.workspaceKey===s.workspaceKey,'INPUT_CHANGED');
      const ctx=bindingContext(tx.projectTx,s,{active:false});
      rows=await withTargets(tx.projectTx,[ws.dir],[],()=>selectCheckpointsForExport(ws.dir,s.settings,
        {...opts,includeVetoed:!!policy.allowVetoed && opts.includeVetoed},ctx));
    }
    const allowed=row=>!row.hardVeto || opts.includeVetoed && policy.allowVetoed;
    let frozen;
    if (!options.exportIndex) frozen=rows;
    else if (a.mode==='ids') frozen=a.ids.map(key=>{
      const row=rows.find(r=>r.id===key);
      guard(row && allowed(row),'NO_EXPORTABLE_ASSET');
      return row;
    });
    else {
      frozen=rows.filter(r=>allowed(r) && (!a.stages || a.stages.includes(r.stage)) && (!a.partIds || a.partIds.includes(r.partId)))
        .sort((x,y)=>Number(!!x.hardVeto)-Number(!!y.hardVeto) || (y.score??-Infinity)-(x.score??-Infinity) ||
          STAGE_PRIORITY[y.stage]-STAGE_PRIORITY[x.stage] || (y.createdAt||'').localeCompare(x.createdAt||'') || x.id.localeCompare(y.id));
      if (opts.dedupeByPart) {
        const first=frozen.filter((r,i)=>frozen.findIndex(t=>t.partId===r.partId)===i);
        frozen=[...first,...frozen.filter(r=>!first.includes(r))];
      }
      frozen=frozen.slice(0,a.count);
    }
    guard(frozen.length,'NO_EXPORTABLE_ASSET');
    const exportId=deterministicId([projectId,taskId,meta.idempotencyKey,meta.requestDigest]);
    const op={operationId:uuid(),exportId,headIds:frozen.map(r=>r.id),state:'accepted',formats:opts.formats,
      frozen:JSON.parse(JSON.stringify(frozen)),inputVersion:s.inputVersion,requestDigest:meta.requestDigest,options:opts};
    s.operations[op.operationId]=op;
    return {operation:opView(op),exportId,frozenIds:op.headIds};
  }
  function enqueueExport(operationId) {
    if (exportsPending.has(operationId)) return;
    exportsPending.add(operationId);
    exportTail=exportTail.then(async ()=>{
      const op=(await ledger.state()).operations[operationId];
      if (op.state!=='accepted') return;
      let items;
      try {
        if (options.finishExport) items=await options.finishExport(op);
        else {
          const ws=await ledger.transaction(tx=>resolveWorkspace(projectId,op.inputVersion,tx.projectTx));
          const result=await exportTraceCheckpoints({...op.options,projectDir,projectId,taskId,dir:ws.dir,
            exportsRoot:options.exportsRoot,exportId:op.exportId,inputVersion:op.inputVersion,
            frozen:op.frozen,requestDigest:op.requestDigest,convertFbxToGlb:options.convertFbxToGlb});
          items=result.items.map(({id,stage,partId,sourceSha256,passed,hardVeto,score,tripo,files})=>({
            id,stage,...(partId && {partId}),sourceSha256,passed,hardVeto,score,...(tripo && {tripo}),files}));
        }
      } catch { /* fail closed */ }
      await ledger.transaction(({s,commit})=>{
        const row=s.operations[operationId];
        if (row.state!=='accepted') return;
        const valid=Array.isArray(items) && items.length===row.frozen.length && row.frozen.every((r,i)=>
          items[i]?.id===r.id && items[i].sourceSha256===r.sha256 && items[i].files?.length===row.formats.length && row.formats.every(f=>
            items[i].files?.filter(x=>x.format===f && validDigest(x.sha256) && x.bytes>0).length===1));
        if (valid) { row.state='succeeded'; row.items=items; }
        else { row.state='failed'; row.errorCode='WORKER_FAILED'; }
        commit('ExportSettled',false,{operationId});
      });
    }).finally(()=>exportsPending.delete(operationId));
  }

  // Local-only stages can have an empty ticket. A worker that might still
  // report usage or owns a pending child must keep its full reservation.
  function emptyJobTicket(s,jobId) {
    const ticket=s.reservations[jobId];
    return ticket?.parentId===null && !ticket.imageApi && Object.values(ticket.amount).every(n=>n===0) &&
      !Object.values(s.reservations).some(r=>r.parentId===jobId) &&
      !Object.values(s.externalEffects).some(e=>e.jobId===jobId && ['intent','submitted','unknown'].includes(e.status));
  }
  function pause(s,mode,events) {
    const op=s.operations[s.activeOperationId];
    if (s.pauseMode==='cancel' && mode==='drain') return {state:s.state,pending:[],epoch:s.epoch};
    if (mode==='cancel' && s.pauseMode!=='cancel') {
      s.epoch++;
      events.push({type:'LeaseChanged',epoch:s.epoch});
      for (const entry of media.values()) entry.revoke();
      for (const turn of turns.values()) turn.abort();
      for (const [key,turn] of Object.entries(s.turns)) {
        if(turn.ended) continue;
        turn.ended=turn.closed=true;
        s.activity.running=s.activity.running.filter(id=>id!==key);
        for (const ref of turn.reservations??[]) if (s.reservations[ref]) settleBudget(s,ref,{},true);
      }
      for (const wake of s.wakeQueue) if(wake.status==='claimed') consumeWake(s,events,wake,'cancelled');
      for (const e of Object.values(s.externalEffects)) if (['intent','submitted'].includes(e.status)) {
        e.status='unknown';
        settleBudget(s,e.effectId,{},true);
        if (e.feeId && s.reservations[e.feeId]) settleBudget(s,e.feeId,{},true);
      }
    }
    s.pauseGateId ??= uuid();
    s.pauseMode=mode;
    if (op) {
      op.closed=true;
      if (mode==='cancel') {
        for (const j of op.jobs.filter(j=>j.status==='running')) {
          running.get(j.jobId)?.abort();
          settleBudget(s,j.jobId,{},!emptyJobTicket(s,j.jobId));
          j.status='cancelled';
          s.meter.used.parallel--;
          s.activity.running=s.activity.running.filter(key=>key!==j.jobId);
        }
      }
      const pending=op.jobs.filter(j=>j.status==='running').map(j=>j.jobId);
      if (pending.length) {
        s.state='PAUSING';
        return {state:s.state,pending,epoch:s.epoch};
      }
      op.state='cancelled';
      events.push({type:'OperationSettled',operationId:op.operationId});
      s.activeOperationId=null;
    }
    s.state='PAUSED';
    events.push({type:'Paused',mode});
    return {state:s.state,pending:[],epoch:s.epoch};
  }
  async function writeAction(tx,ctx,request,meta,events) {
    const {s}=tx,{action,args:a}=request;
    const done=(type,data,production=true,wake=null)=>({type,data,production,wake});
    if (action==='export') return done('ExportAccepted',await freezeExport(tx,a,meta),false);
    if (action==='skill') {
      guard(!terminal.includes(s.state) || ctx.scope==='post' && s.postDelivery && !s.postDelivery.proposalId,'INVALID_STATE');
      guard(a.evidenceIds.every(key=>s.heads[key] || s.decisions[key]),'NOT_FOUND');
      const proposalId=uuid();
      const proposal=registry.localProposal({...a,body:a.content,taskId},proposalId);
      s.proposals[proposalId]=proposal;
      events.push({type:'SkillProposed',proposalId,title:proposal.title,summary:proposal.summary});
      if (ctx.scope==='post') s.postDelivery.proposalId=proposalId;
      return done('SkillProposed',{op:'propose',proposalId,state:'pending_review'},false);
    }
    guard(!terminal.includes(s.state) && s.state!=='RECOVERING','INVALID_STATE');
    if (action==='pause') {
      const changed=s.state!=='PAUSED' || s.pauseMode!==a.mode;
      const data=pause(s,a.mode,events);
      return done(data.state==='PAUSED'?'Paused':'PauseRequested',data,changed);
    }
    guard(!s.userGate,'APPROVAL_REQUIRED');
    guard(quiet.includes(s.state) && !s.activeOperationId,'INVALID_STATE');
    guard(!s.revisionOnly || action==='revise','APPROVAL_REQUIRED');
    guard(s.inputDigest===s.observedDigest || action==='revise' && a.kind==='inputs','INPUT_CHANGED');
    guard(!s.inputApproval || action==='revise' && a.kind==='inputs','INPUT_CHANGED');
    await checkBom(s);
    const decision=s.pendingDecision;
    if (action==='plan') {
      guard(!decision || decision.kind==='BOM_READY' && s.productionApprovedBom===s.activeBomId,'STALE_DECISION');
      guard(!a.proposedBom || !s.activeBomId,'INVALID_STATE');
      if (automatic && !s.forkScope) {
        guard(a.target==='final' && a.intent==='production' && !a.partIds && a.wholeViews==='required','ROUTE_INVALID');
        guard(s.activeBomId || a.proposedBom,'INVALID_REQUEST');
      }
      const draft=a.proposedBom;
      if (draft && s.inputs.some(i=>i.role==='source_image' || i.role==='mask_ref')) {
        const view=media.get(ctx.turnId);
        if (view) guard(view.inputVersion===s.inputVersion,'INPUT_CHANGED');
        guard(view && !view.missingCritical(),'VISION_REQUIRED');
      }
      const manifest=draft && manifestFor(draft.parts,draft.dimensions,draft.summary);
      if (policy.intent==='analysis_only' && !s.startApproved) guard(a.intent==='analysis_only','APPROVAL_REQUIRED');
      const compiled=planFor(s.forkScope?{...a,wholeViews:s.forkScope.wholeViews}:a,
        manifest?.parts || s.bom?.parts || [],s.settings,s);
      if (s.forkScope) {
        guard(subset(compiled.partIds,s.forkScope.partIds) && compiled.partIds.length===s.forkScope.partIds.length &&
          a.target===s.forkScope.sequence.at(-1) && !a.proposedBom,'SCOPE_DENIED');
        compiled.wholeViews=s.forkScope.wholeViews;
        compiled.requireFinal=false;
      }
      tightenBudget({meter:structuredClone(s.meter)},a.budget);
      if (manifest) await writeBom(tx,request,meta,manifest);
      tightenBudget(s,a.budget);
      dismiss(s,events);
      install(s,compiled);
      const wake=s.bom ? gateBom(tx,events) : null;
      const next=!s.bom?['bom']:a.target==='bom'?[]:compiled.wholeViews==='required'?['whole_views']:
        [...new Set(compiled.partIds.map(k=>compiled.routes[k][0]).filter(Boolean))];
      return done('PlanCommitted',{planId:s.planId,target:s.target,budget:s.meter,next,partIds:compiled.partIds,
        activeBomId:s.activeBomId,decision:s.pendingDecision,requiresConfirmation:!!s.userGate},true,wake);
    }
    if (action==='advance') {
      guard(!s.pauseMode && s.planId===a.planId && s.activeBomId && s.intent==='production' && s.target!=='bom','INVALID_STATE');
      guard(a.decisionId===decision?.decisionId && (!decision || decision.evidenceDigest===evidenceDigest(s,decision.evidence)),'STALE_DECISION');
      guard(!decision || decision.allowed.includes('advance'),'INVALID_STATE');
      guard(!blockingGroups(s).length,'NO_PROGRESS');
      const draft=rejectedDraft(s);
      if (draft?.viewEdit)
        guard(draft.viewEdit.redrawViews.includes(draftFailure(s,draft).view) || measuredRepair(s,draft) ||
          ctx[hostWake] && recheckAlignedFront(s,draft,s.wakeQueue.find(w=>w.wakeId===ctx[hostWake])),
          'CONSTRAINT_CONFLICT','viewEdit.redrawViews');
      tx.assertProductionLease();
      if (s.feeApproval) guard(Date.parse(s.feeApproval.expiresAt)>now(),'APPROVAL_REQUIRED');
      const partIds=a.partIds || s.plan.partIds;
      guard(subset(partIds,s.plan.partIds) && (!ctx.allowedIds || subset(partIds,ctx.allowedIds)),'SCOPE_DENIED');
      // Avoid paying for upstream images when the approved cloud route cannot finish.
      if (autoAdvance && decision?.kind==='BOM_READY') {
        const available=s.meter.limit.maxTripoCalls-s.meter.used.tripoCalls-s.meter.reserved.tripoCalls;
        guard((decision.evidence.estimate?.tripoCalls??0)<=available,'BUDGET_EXHAUSTED');
      }
      guard(await options.preflight?.(s)!==false,'BLENDER_REQUIRED');
      const grantedJobs=Math.min(a.maxJobs,remainingQuota(s.meter,'jobs'));
      guard(grantedJobs>0 && remainingQuota(s.meter,'activeMs')>0,'BUDGET_EXHAUSTED');
      const op={operationId:uuid(),state:'accepted',partIds,epoch:s.epoch,until:confirmEachStage?'one_stage':a.until,grantedJobs,claimed:0,
        headIds:[],closed:false,phase:decision?.evidence.phase ?? null};
      if (op.phase) guard(partIds.length===s.plan.partIds.length,'SCOPE_DENIED');
      // A failed or unaudited root stage still belongs to its original, separately granted phase.
      if (!op.phase && s.rootPhase) op.phase=s.rootPhase;
      // Only delegated, independent part work may overlap stage boundaries.
      // Keep whole-model, manual, fork, fee-bearing Tripo and confirmation
      // boundaries intact. A one-stage grant still allows one step per part.
      if (autoAdvance && (automatic || a.until==='next_milestone') && !confirmEachStage && !s.forkScope && !op.phase && s.plan.partIds.length>1 &&
          (s.plan.wholeViews!=='required' || boundHead(s,null,'whole_views')?.passed) &&
          partIds.every(id=>!s.plan.routes[id].some(stage=>tripoStages.includes(stage)))) op.pipeline=true;
      op.jobs=compileJobs(s,op,schedule);
      if (!op.phase && !op.jobs.length)
        guard(!s.bom.parts.some(p=>partIds.includes(p.id) && matchingMirrorAudit(s,p)==='failed'),'NO_PROGRESS');
      // Dispatch checks must see the actual batch. A sibling's future image
      // route cannot block a read-only review of an existing checkpoint.
      if (!op.pipeline && op.jobs.some(j=>j.kind==='audit_only')) {
        op.jobs=op.jobs.filter(j=>j.kind==='audit_only');
        op.until='one_stage';
      }
      // A native scheduler may advance immediately after revising several
      // parts, before turn settlement. Check the actual replacement batch
      // against the task cap, independent of the per-operation grant.
      if (autoAdvance && !s.forkScope && ['final','whole_views','part_views'].includes(s.target) && !s.meter.continuous) {
        const replacements=op.jobs.filter(j=>j.kind==='produce' &&
          (s.strategies[stageKey(j.partId,j.stage)] || s.audits[boundHead(s,j.partId,j.stage)?.id]==='failed'));
        const required=2*replacements.length;
        if (required>remainingQuota(s.meter,'jobs')) {
          pauseForRepair(s,events,null,required);
          if (ctx[hostWake]) consumeWake(s,events,s.wakeQueue.find(w=>w.wakeId===ctx[hostWake]),'BUDGET_EXHAUSTED');
          tx.commit('Paused',true,{},events);
          guard(false,'BUDGET_EXHAUSTED');
        }
      }
      if (ctx[hostWake] && decision?.kind==='BATCH_EXCEPTION' && reviewBatch(s,decisionOperation(s)))
        op.reviewRetry=true;
      if (ctx[hostWake] && decision?.kind==='BATCH_EXCEPTION' && retryableCliImages(s,decisionOperation(s)))
        op.imageRetry=true;
      // A deterministic script with the same parameters would reproduce the
      // rejected mesh. A new parameter patch detaches that failed binding.
      guard(!op.jobs.some(j=>j.geometryEdit && boundHead(s,j.partId,'clay')),'NO_PROGRESS');
      if (autoAdvance && options.validateEdit)
        guard(!op.jobs.some(j=>j.kind==='produce' && j.stage==='material' && boundHead(s,j.partId,j.stage)),
          'NO_PROGRESS','materialSettings');
      if (options.checkDispatch) {
        const imageOptions=await imagePolicy(s);
        try { op.jobs=await checkedBatch(op,op.jobs,imageOptions); }
        catch (e) {
          if (ctx[hostWake] && s.meter.imageApi && imageOptions.cliOnly && e.code==='BUDGET_EXHAUSTED') {
            pause(s,'drain',events);
            s.pendingReasons=[e.code];
            s.pauseBudgetIssue='image';
            consumeWake(s,events,s.wakeQueue.find(w=>w.wakeId===ctx[hostWake]),e.code);
            tx.commit('Paused',true,{},events);
          }
          // The configured routes have no usable subscription. Ask before
          // claiming a job or charging an attempt to its stage.
          if (imageOptions.requireFeeApproval && e.code==='APPROVAL_REQUIRED') {
            const g=gate(s,'fee','仅有付费生图渠道可用，确认本次任务的费用上限？');
            g.forImages=true;
            if (decision) decision.requiresUser=true;
            if (ctx[hostWake]) consumeWake(s,events,s.wakeQueue.find(w=>w.wakeId===ctx[hostWake]),'APPROVAL_REQUIRED');
            tx.commit('FeeApprovalRequired',true,{},events);
          }
          throw e;
        }
      }
      guard(op.jobs.length || !op.phase && s.plan.partIds.every(id=>s.plan.routes[id].every(k=>boundHead(s,id,k)?.passed)),'ROUTE_INVALID');
      tx.pendingDir(op.operationId);
      dismiss(s,events);
      s.operations[op.operationId]=op;
      s.activeOperationId=op.operationId;
      s.state='RUNNING';
      if (!op.jobs.length) {
        const wake=await finish(tx,op,events);
        return done('AdvanceAccepted',{operation:opView(op),planId:s.planId,grantedJobs:0},true,wake);
      }
      return done('AdvanceAccepted',{operation:opView(op),planId:s.planId,grantedJobs});
    }
    if (action==='revise') {
      let wake=null,invalidated=[],reused=[];
      const userRevision=s.revisionOnly || ctx.trusted===true && ctx.source==='ui' ||
        s.wakeQueue.some(w=>w.status==='claimed' && w.scope==='production' && w.turnId===ctx.turnId &&
          !w.operationId && s.messages?.[w.eventId]);
      if (s.forkScope) guard(a.kind==='strategy' && (!a.partIds || subset(a.partIds,s.forkScope.partIds)) &&
        s.forkScope.sequence.includes(a.stage),'SCOPE_DENIED');
      if (a.kind==='inputs') {
        guard(s.inputApproval===a.inputDigest && a.inputDigest===s.observedDigest,'APPROVAL_REQUIRED');
        invalidated=Object.keys(s.heads);
        const binding=await options.resolveVersion?.(a.inputDigest,tx.projectTx)??currentWorkspace(tx.projectTx,projectId);
        if (binding) guard(binding.inputDigest===a.inputDigest && id(binding.inputVersion) &&
          binding.inputVersion!==s.inputVersion && resolveWorkspace(projectId,binding.inputVersion,tx.projectTx).inputDigest===a.inputDigest,'INPUT_CHANGED');
        s.historyRef={taskId,inputVersion:s.inputVersion,workspaceKey:s.workspaceKey,
          checkpointId:s.selected.root??Object.values(s.selected)[0]??null,
          reason:binding && binding.stamp!==(s.proportionStamp??'keep')?'proportion_changed':'references_changed',
          at:new Date(now()).toISOString()};
        events.push({type:'PlanRevised',historyRef:s.historyRef});
        s.inputDigest=a.inputDigest;
        s.inputVersion=binding?.inputVersion??uuid();
        s.semanticDigest=binding?.semanticDigest??a.inputDigest;
        s.workspaceKey=binding?.workspaceKey??a.inputDigest.slice(0,16)+'-'+s.inputVersion;
        s.proportionStamp=binding?.stamp??'keep';
        beginViewVersion(s);
        s.branches={}; s.bindingProofs={}; s.bindingSkills={}; s.retiredParts=[]; s.audits={}; s.progress={}; s.baseId=null; s.verifications={}; s.strategies={};
        if (s.stageEdits) s.stageEdits={};
        s.feeApproval=null; s.deliveryApproval=null; s.productionApprovedBom=null;
        s.selectionBaseline='unbound';
        s.skillReads=[]; s.meshMetrics={};
        s.inputApproval=null; s.bom=null; s.activeBomId=null; s.bindings={}; s.selected={}; s.heads={};
        currentInputs=options.resolveInputs?.(a.inputDigest) || [];
        s.inputs=createInputTurn(currentInputs,{role:'scheduler',epoch:s.epoch,inputVersion:s.inputVersion},
          {vision:{tested:false}}).inputs;
        dismiss(s,events);
        install(s,null);
      } else {
        guard(s.bom && s.plan,'INVALID_STATE');
        if (a.partIds) guard(subset(a.partIds,s.bom.parts.map(p=>p.id)),'SCOPE_DENIED');
        if (a.kind==='strategy') {
          const blocked=blockingGroups(s).length;
          if (autoAdvance && options.validateEdit && a.stage==='material' && !a.materialSettings)
            guard(!(a.partIds??s.plan.partIds).some(id=>boundHead(s,id,a.stage)),'NO_PROGRESS','materialSettings');
          const revision=stageEdit(s,a,s.policy.requiredWholeRoles??schedule.wholeRoles);
          if (revision) {
            const automaticRepair=autoAdvance && !s.forkScope && repairDecision(s) &&
              s.wakeQueue.some(w=>w.status==='claimed' && w.turnId===ctx.turnId && w.operationId &&
                w.decisionId===s.pendingDecision.decisionId);
            await options.validateEdit?.(s,revision,{automaticRepair});
            invalidated=queueStageEdit(s,revision);
            if (revision.edit.viewEdit && userRevision && !automaticRepair)
              beginViewVersion(s,revision.partId);
          }
          const targets=a.partIds || s.plan.partIds;
          const keys=['whole_views','assembly','final'].includes(a.stage) ? [stageKey(null,a.stage)] : targets.map(k=>stageKey(k,a.stage));
          for (const key of keys) {
            const group=s.progress[key];
            const attempt=revision?digest([a.brief,revision.edit]):a.brief;
            if (group?.blocked) guard(!group.tried.includes(attempt),'NO_PROGRESS');
            if (group) { group.tried.push(attempt); group.blocked=false; }
            if (s.branches[key]?.heldPart) delete s.branches[key].heldPart;
            s.strategies[key]=a.brief;
          }
          // A typed edit can address only one part. Permit a strict reduction
          // of the blocked set; advance still checks that the set is empty.
          guard(!blocked || blockingGroups(s).length<blocked,'NO_PROGRESS');
          dismiss(s,events);
          const prior={...s.plan};
          if (prior.allParts) delete prior.partIds;
          const plan=planFor(prior,s.bom.parts,s.settings,s);
          preserveParentSkills(s,plan);
          install(s,plan);
          if (s.revisionOnly) wake=gateBom(tx,events);
        } else {
          guard(a.kind==='route' || a.baseId===s.activeBomId,'STALE_DECISION');
          const parts=a.parts || s.bom.parts.map(p=>a.partIds.includes(p.id)?{...p,surfaceType:a.surfaceType}:p);
          guard(!Object.values(s.externalEffects).some(e=>['intent','submitted','unknown'].includes(e.status)),'OUTCOME_UNKNOWN');
          tx.assertProductionLease();
          guard(!parts.some(p=>s.retiredParts?.includes(p.id)),'ROUTE_INVALID');
          const retiredIds=s.bom.parts.filter(p=>!parts.some(n=>n.id===p.id)).map(p=>p.id);
          const manifest=manifestFor(parts,a.dimensions ?? s.bom.dimensions,s.bom.summary);
          const changedBom=userRevision && a.kind==='bom' &&
            digest([parts,manifest.dimensions??null])!==digest([s.bom.parts,s.bom.dimensions??null]);
          const prior={...s.plan};
          if (prior.allParts) delete prior.partIds;
          let plan;
          try { plan=planFor(prior,parts,s.settings,s); } catch (e) { if (e.code!=='ROUTE_INVALID') throw e; plan=null; }
          const old=s.bindings;
          await writeBom(tx,request,meta,manifest);
          dismiss(s,events);
          install(s,plan);
          (s.retiredParts??=[]).push(...retiredIds);
          ({invalidated,reused}=await rebind(s,old));
          if (changedBom) beginViewVersion(s,null,true);
          for (const g of Object.values(s.progress)) if (a.kind==='route' && a.partIds.includes(g.partId)) g.blocked=false;
          if (plan) wake=gateBom(tx,events);
        }
      }
      s.revisionOnly=false;
      return done('PlanRevised',{planId:s.planId,inputVersion:s.inputVersion,bomId:s.activeBomId,reused,
        invalidated,pendingParts:s.plan?.partIds.filter(id=>s.plan.routes[id].some(k=>!boundHead(s,id,k)?.passed)) || []},true,wake);
    }
    const head=byId(s.heads,a.checkpointId);
    const active=head.id===s.activeBomId || Object.values(s.bindings).includes(head.id);
    if (action==='select') {
      guard((head.partId??null)===(a.partId??null) && head.passed && !head.hardVeto,'LINEAGE_INVALID');
      if (s.forkScope) guard(s.forkScope.partIds.includes(a.partId) && s.forkScope.sequence.includes(head.stage) &&
        !s.inherited?.includes(head.id),'SCOPE_DENIED');
      const previous=stageHead(s,a.partId);
      let invalidated=[];
      if (previous?.id!==head.id) {
        invalidated=selectStageHead(s,head);
        if (s.bindingProofs?.[head.id]) assertBindingProof(s,head);
        // Validate the proposed binding, including its on-disk receipt, before
        // committing. A rejected validation rolls the transaction back.
        if (!active) guard(await options.validateHead?.(s,head)===true,'LINEAGE_INVALID');
        dismiss(s,events);
        s.state=s.pauseMode?'PAUSED':'READY';
      }
      return done('HeadSelected',{previous,selected:head,invalidated});
    }
    guard(active,'LINEAGE_INVALID');
    const delivery=a.scope==='delivery';
    if (delivery) {
      guard(s.state==='DECISION' && decision?.evidence.phase==='publish' &&
        decision.evidence.candidate.id===head.id && decision.evidenceDigest===a.evidenceDigest &&
        evidenceDigest(s,decision.evidence)===a.evidenceDigest,'STALE_DECISION');
      guard((policy.deliveryAuthorized && !confirmEachStage && !options.requireUserDelivery) || s.deliveryApproval===a.evidenceDigest,'APPROVAL_REQUIRED');
    } else guard(a.evidenceDigest===evidenceDigest(s,head),'STALE_DECISION');
    const checks=[{name:'head',passed:head.passed},...(await options.verify?.(s,head,a.scope,tx.projectTx) || [])];
    const pending=delivery ? [...decision.evidence.pending,...(head.pendingStages??[])] : [];
    if (delivery) {
      const {components}=decision.evidence;
      if (s.plan.constraints) {
        const fresh=structuredClone(decision.evidence);
        if (options.deliveryEvidence) await options.deliveryEvidence(s,fresh,tx.projectTx);
        for (const c of fresh.components) {
          const metrics=s.meshMetrics?.[c.head.id]??c.head;
          checkSkillMetrics(s.plan.constraints,c.partId,c.head.stage,options.deliveryEvidence?c:metrics);
        }
      }
      checks.push({name:'scope',passed:components.length===s.plan.partIds.length && s.plan.partIds.every(partId=>{
        const c=components.find(p=>p.partId===partId);
        return c?.head.id===s.selected[partId] && s.plan.routes[partId].every(stage=>{
          const h=s.heads[s.bindings[stageKey(partId,stage)]];
          return h?.passed && s.audits[h.id]==='passed' && !h.hardVeto && !h.needsReview && !h.pendingStages?.length;
        }) && (!s.forkScope || !s.inherited.includes(c.head.id));
      })},{name:'target',passed:(!(s.plan.requireFinal || s.target==='final') || head.stage==='final') &&
        s.audits[head.id]==='passed' && !head.hardVeto && !head.needsReview});
    }
    const passed=checks.every(x=>x.passed===true) && !pending.length;
    const data={passed,scope:a.scope,head,evidenceDigest:a.evidenceDigest,checks,pending,published:delivery && passed};
    if (delivery && passed) {
      guard(options.buildPublication || options.commitPublication,'INVALID_STATE');
      // Bind the explicit delegation to this exact, freshly verified publication.
      if (autoAdvance && policy.deliveryAuthorized && !confirmEachStage && !options.requireUserDelivery)
        s.deliveryApproval=decision.evidenceDigest;
      if (options.buildPublication) {
        const operationId=deterministicId([taskId,meta.idempotencyKey,meta.requestDigest]);
        const built=await options.buildPublication(s,decision,{taskId,operationId,tx:tx.projectTx});
        guard(built.archive.base.hash===decision.evidence.projectDigest,'INPUT_CHANGED');
        ctx.checkAuthorization?.();
        const intent=stagePublication(tx.projectTx,{...built,taskId,operationId,evidence:decision.evidenceDigest});
        s.publication={intent,progress:0,meta:{...meta,operationId},data,turnId:ctx.turnId};
        s.idempotency[meta.idempotencyKey]={requestDigest:meta.requestDigest,operationId,replyRef:null,commitSeq:s.lastSeq+1};
        tx.commit('PublishIntent',false,s.publication.meta);
        return {publication:true};
      }
      const published=await options.commitPublication(s,decision);
      guard(validDigest(published?.digest),'OUTCOME_UNKNOWN');
      s.published=published;
      s.state='COMPLETED';
      dismiss(s,events);
      events.push({type:'Published',digest:published.digest});
    }
    s.verifications[head.id]=data;
    return done('VerificationRecorded',data);
  }

  async function finishPublication(tx,requestId) {
    const {s,commit,projectTx}=tx,{intent,data,meta,turnId}=s.publication;
    try {
      s.published=await commitPublication(projectTx,intent,{fault:options.publicationFault,onProgress(i){
        if (s.publication.progress>i) return;
        s.publication.progress=i+1;
        commit('PublishProgress',false,meta);
      }});
    } catch (error) {
      if (error.code==='OUTCOME_UNKNOWN') {
        s.state='RECOVERING';
        s.recoveryError='OUTCOME_UNKNOWN';
        commit('PublicationBlocked',false,meta);
      }
      throw error;
    }
    const events=[];
    dismiss(s,events);
    s.state='COMPLETED';
    s.verifications[data.head.id]=data;
    s.turns[turnId]={...s.turns[turnId],closed:true};
    const result={v:1,requestId,action:'verify',projectId,taskId,revision:s.revision+1,seq:s.lastSeq+1,
      replayed:false,ok:true,data};
    Object.assign(s.idempotency[meta.idempotencyKey],{replyRef:tx.put(result),commitSeq:result.seq});
    s.publication.settled=true;
    commit('Published',true,meta,events);
    feedback(s,{positive:true});
    clearPublication(projectTx,intent);
    return result;
  }

  async function handle(context,rawRequest) {
    const requestId=uuid();
    let action=null,revision=null,seq=null;
    try {
      const answer=await ledger.transaction(async tx=>{
        const {s,commit}=tx;
        auth(context,s);
        if (context.checkAuthorization) tx.commit=(type,...args)=>{
          // Once the durable publication intent is accepted its progress must
          // remain recoverable, even if the client loses its response.
          if (type!=='PublishProgress' && type!=='Published') context.checkAuthorization();
          commit(type,...args);
        };
        if (!context.trusted || context.source!=='ui') {
          debit(s,{toolCalls:1});
          commit('ToolCalled');
        }
        revision=s.revision; seq=s.lastSeq;
        if (context[hostWake]) guard(s.wakeQueue.some(w=>w.wakeId===context[hostWake] && w.status==='pending') &&
          !s.userGate && !s.pauseMode && !s.wakeQueue.some(w=>w.status==='claimed' || (w.status==='pending' && s.messages?.[w.eventId])),'STALE_DECISION');
        const request=context.action ? normalizeAdapterEnvelope(context,rawRequest) : parseFrame(rawRequest);
        guard(request?.v===1,request?.v===undefined?'INVALID_REQUEST':'UNSUPPORTED_VERSION');
        guard(validateCanonicalRequest(request));
        guard(request.projectId===projectId && request.taskId===taskId,'SCOPE_DENIED');
        action=request.action;
        const {args,expectedRevision,idempotencyKey:key}=request;
        scope(context,action,args);
        const read=productionRead(action,args);
        const requestDigest=read ? null : digest({v:1,action,expectedRevision,args});
        const existing=key && s.idempotency[key];
        if (existing) {
          guard(context.source!=='mcp' || !existing.replyRef,'IDEMPOTENCY_CONFLICT');
          guard(existing.requestDigest===requestDigest,'IDEMPOTENCY_CONFLICT');
          if (existing.replyRef) return {...tx.get(existing.replyRef),requestId,replayed:true};
        }
        guard(expectedRevision===undefined || expectedRevision===s.revision,'REVISION_CONFLICT');
        const reply={v:1,requestId,action,projectId,taskId,revision,seq,replayed:false,ok:true};
        if (read) {
          const data=await readAction(tx,context,request);
          if (args.kind==='checkpoint' && args.include?.includes('receipt') && data.head.stage==='clay' && options.clayOperations)
            data.receipt={...data.receipt,...await options.clayOperations(s,data.head)};
          if (args.kind==='checkpoint' && args.include?.includes('previews')) {
            const scope=context.trusted?uiScope(s):{taskId,epoch:s.epoch,inputVersion:s.inputVersion,role:'scheduler',turnId:context.turnId};
            const store=context.trusted?previews:context.previewStore;
            if (store) data.previews=await options.checkpointPreviews?.(s,data.head,store,scope) || [];
            if (!context.trusted) {
              const sent=context.promptCheckpoints?.get(data.head.id);
              if (sent && sent.length===data.previews.length && sent.every((p,i)=>p.sha256===data.previews[i].sha256))
                data.referencesInPrompt=sent.map(p=>p.imageNumber);
              else for (const p of data.previews) context.blocks?.push(store.resolve(scope,data.head.id,p));
            }
          }
          if (context.trusted && data.decision && options.decisionPreviews)
            data.decision=await options.decisionPreviews(s,data.decision,previews,uiScope(s));
          return {...reply,data};
        }
        if (action!=='pause') assertProjectWritable(projectDir);
        for (const name of ['goal','reason','brief','title','content']) guard(args[name]===undefined || args[name].trim());
        const turn=s.turns[context.turnId] || {prepared:0,closed:false};
        const close=closing(action,args),prepare=!close && action!=='export';
        guard(!turn.closed && !turn.ended,'INVALID_STATE');
        guard(!prepare || turn.prepared<4,'INVALID_STATE');
        guard(!['draft','post'].includes(context.scope) || context.scope==='post' && action==='skill' &&
          s.wakeQueue.some(w=>w.scope==='post' && w.status==='claimed' && w.turnId===context.turnId),'SCOPE_DENIED');
        guard(!Object.entries(s.idempotency).some(([k,v])=>!v.replyRef && k!==key),'OUTCOME_UNKNOWN');
        const meta={requestDigest,idempotencyKey:key,actor:'scheduler'},events=[];
        const baseline=context.checkAuthorization && structuredClone(s);
        let outcome;
        try {
          outcome=await writeAction(tx,context,request,meta,events);
          context.checkAuthorization?.();
        } catch (error) {
          if (error.code==='AUTH_REVOKED' && baseline && s.idempotency[key]?.preallocatedId) {
            // The receipt can stay unbound. A cancelled intent must not pin the
            // project in OUTCOME_UNKNOWN or install an unapproved BOM.
            const {lastHash,lastSeq,updatedAt}=s;
            for (const k of Object.keys(s)) delete s[k];
            Object.assign(s,baseline,{lastHash,lastSeq,updatedAt});
            delete s.idempotency[key];
            commit('ArtifactCancelled',false,meta);
          }
          throw error;
        }
        const {type,data,production,wake,publication}=outcome;
        if (context[hostWake]) {
          const pending=s.wakeQueue.find(w=>w.wakeId===context[hostWake]);
          if (pending?.status==='pending') consumeWake(s,events,pending);
        }
        if (publication) return finishPublication(tx,requestId);
        if (prepare) turn.prepared++;
        if (close) turn.closed=true;
        if (context[hostWake]) turn.ended=true;
        s.turns[context.turnId]=turn;
        const result={...reply,revision:s.revision+Number(production),seq:s.lastSeq+1,data};
        const operationId=data.operation?.operationId ?? s.idempotency[key]?.operationId ?? null;
        s.idempotency[key]={requestDigest,operationId,replyRef:tx.put(result),commitSeq:result.seq};
        commit(type,production,{...meta,wake,operationId},events);
        if (data.published) feedback(s,{positive:true});
        if (action==='select' && data.previous && data.previous.id!==data.selected.id)
          feedback(s,{stage:data.previous.stage});
        return result;
      });
      if (answer.ok && answer.action==='export' && !answer.replayed) enqueueExport(answer.data.operation.operationId);
      return answer;
    } catch (e) {
      const error=publicError(e);
      if (error.code==='REVISION_CONFLICT') error.currentRevision=revision;
      if (['FORBIDDEN','SCOPE_DENIED','STALE_EPOCH'].includes(error.code)) revision=seq=null;
      return {v:1,requestId,action,revision,seq,replayed:false,ok:false,error};
    }
  }

  async function deliverTrustedEvent(context,event) {
    const answer=await ledger.transaction(async tx=>{
      const {s,commit}=tx;
      auth(context,s,true);
      const {eventId,type,expectedRevision}=event;
      guard(id(eventId) && ['UserMessageReceived','InputChangeObserved','UserDecision','TaskForked','PostDeliveryRequested'].includes(type));
      guard(context.source==='ui' || type==='InputChangeObserved','FORBIDDEN');
      if (event.tokenBudgetCheck!==undefined) {
        guard(type==='UserDecision' && event.option==='resume' && typeof event.tokenBudgetCheck==='boolean');
        guard(automatic && !s.forkScope,'SCOPE_DENIED');
      }
      const hash=event.uiDigest ?? digest(event),prior=s.trustedEvents[eventId];
      if (prior) {
        guard(prior.hash===hash,'IDEMPOTENCY_CONFLICT');
        return {...prior.answer,replayed:true};
      }
      guard(expectedRevision===s.revision,'REVISION_CONFLICT');
      const events=[];
      let wake,production=false,data={};
      if (type==='TaskForked' || type==='PostDeliveryRequested') {
        guard(s.state==='COMPLETED' && s.published?.digest===event.deliveryDigest,'STALE_DECISION');
        if (type==='TaskForked') {
          guard(matchesDefinition('budget',event.budget) && event.partIds?.length &&
            subset(event.partIds,s.plan.partIds) && event.sequence?.length &&
            event.sequence.every(k=>matchesDefinition('stage',k)),'SCOPE_DENIED');
          const child=uuid();
          const start=event.partIds.map(k=>{
            const route=s.plan.routes[k],offset=route.indexOf(event.sequence[0]);
            guard(offset>=0 && event.sequence.every((stage,i)=>route[offset+i]===stage),'ROUTE_INVALID');
            return s.heads[s.bindings[stageKey(k,event.sequence[0])]];
          });
          const delivered=Object.values(s.decisions).find(d=>d.evidence.phase==='publish' &&
            (!s.deliveryApproval || d.evidenceDigest===s.deliveryApproval));
          const placements=Object.fromEntries((delivered?.evidence.components??[])
            .filter(c=>event.partIds.includes(c.partId)).map(c=>[c.partId,c.placement]));
          for (const h of start) guard(h?.passed && await options.validateHead?.(s,h)===true,'LINEAGE_INVALID');
          s.forks[child]={parent:taskId,deliveryDigest:event.deliveryDigest,start,placements,partIds:event.partIds,
            sequence:event.sequence,inputVersion:s.inputVersion,inputDigest:s.inputDigest,budget:event.budget,
            ...(event.reason && {reason:event.reason})};
          data={taskId:child};
        } else {
          guard(event.authorized===true,'FORBIDDEN');
          if (!s.postDelivery) {
            s.postDelivery={deliveryDigest:event.deliveryDigest,eventId};
            wake={eventId,scope:'post'};
          }
        }
      } else {
        guard(!terminal.includes(s.state),'INVALID_STATE');
        if (type==='UserMessageReceived') {
          guard(matchesDefinition('message',event.text) && event.text.trim());
          for (const w of s.wakeQueue) if (w.requiresProbe && w.status==='pending') consumeWake(s,events,w,'superseded');
          (s.messages??={})[eventId]={text:event.text,locale:event.locale??'zh-CN'};
          if (event.confirmBeforeProduction || event.intent==='analysis_only') {
            s.startApproved=false;
            s.reviewRequested=true;
          }
          if (s.state==='RUNNING' && event.change) {
            pause(s,'drain',events);
            production=true;
          }
          wake={eventId,scope:s.userGate?'draft':'production'};
        } else if (type==='InputChangeObserved') {
          guard(validDigest(event.observedDigest));
          production=s.observedDigest!==event.observedDigest;
          if (production) {
            for (const w of s.wakeQueue) if (w.requiresProbe && w.status==='pending') consumeWake(s,events,w,'superseded');
            if (s.activeOperationId || turns.size) {
              pause(s,'cancel',events);
              s.pauseMode=null;
            } else s.epoch++;
            s.observedDigest=event.observedDigest;
            s.inputApproval=null;
            s.gates=s.gates.filter(g=>g.kind!=='input');
            s.userGate=s.gates[0] || null;
            if (event.observedDigest!==s.inputDigest) {
              // Keep an explicit pause intact while allowing a new input.
              if (s.state==='PAUSED' && !s.userGate && stageExhausted(s))
                s.state='WAITING_USER';
              gate(s,'input','确认采纳已变更的项目输入？',null);
            } else if (!s.userGate) s.state=s.pauseMode?'PAUSED':s.pendingDecision?'DECISION':s.plan?'READY':'IDLE';
            wake={eventId};
          }
        } else {
          const {option,authorizationId,gateId,decisionId,evidenceDigest:proof}=event;
          let resumeMessageId;
          guard(id(authorizationId) && !s.userApprovalRefs[authorizationId] && Date.parse(event.expiresAt)>now(),'APPROVAL_REQUIRED');
          if (option==='resume') {
            guard(!Object.values(s.externalEffects).some(e=>['unknown','intent','submitted'].includes(e.status)),'OUTCOME_UNKNOWN');
            guard(s.state==='PAUSED' && event.scope==='resume' && decisionId===(s.pendingDecision?.decisionId ?? null) &&
              proof===(s.pendingDecision?.evidenceDigest ?? s.inputDigest),'STALE_DECISION');
            if (event.uiDigest) guard(gateId===s.pauseGateId,'STALE_DECISION');
            const deferred=resumablePartPeers(s);
            guard(!taskBudgetBlocked(s) && (!stageExhausted(s) || deferred),'BUDGET_EXHAUSTED');
            // Change only future CLI worker settlements. The failed job and all
            // of its usage stay on the ledger, and the current gate still applies.
            if (event.tokenBudgetCheck!==undefined) s.meter.tokenBudgetCheck=event.tokenBudgetCheck;
            if (deferred) {
              holdParts(s,deferred);
              dismiss(s,events);
            }
            if (s.pendingDecision?.evidence.draftStall && rejectedDraft(s))
              delete s.branches['root:whole_views'].draftRejections;
            // Resume acknowledges this issue without refunding any usage.
            const evidence=s.pendingDecision?.evidence;
            const stalled=(evidence?.partViewStalls??[]).map(id=>stageKey(id,'part_views'));
            if (evidence?.wholeViewStall) stalled.push('root:whole_views');
            for (const key of stalled) {
              s.progress[key].stale=0;
              delete s.progress[key].issueCounts;
              s.branches[key].stale=0;
            }
            s.pauseMode=null;
            s.pauseGateId=null;
            if (s.pauseBudgetIssue) {
              s.pauseBudgetIssue=null;
              s.pauseStageBudget=null;
              s.pauseRequiredJobs=null;
              s.pendingReasons=[];
            }
            s.state=s.userGate?'WAITING_USER':s.pendingDecision?'DECISION':s.plan?'READY':'IDLE';
            events.push({type:'ResumeRequested'});
          } else {
            const g=s.userGate;
            guard(s.state==='WAITING_USER' && g && gateId===g.gateId && g.decisionId===decisionId &&
              proof===g.evidenceDigest && event.scope===g.kind,'STALE_DECISION');
            guard(['approve','reject','revise','start'].includes(option));
            if (option==='reject') pause(s,'drain',events);
            else {
              if (option==='revise') {
                guard(g.kind!=='input' && !s.forkScope,'SCOPE_DENIED');
                s.revisionOnly=true;
                s.gates=[];
              } else {
                guard(option!=='start' || g.kind==='production','SCOPE_DENIED');
                if (g.kind==='production') {
                  guard(s.intent!=='analysis_only' || option==='start','APPROVAL_REQUIRED');
                  s.productionApprovedBom=s.activeBomId;
                  if (option==='start') s.startApproved=true;
                }
                if (g.kind==='input') { s.inputApproval=s.observedDigest; s.gates=[]; }
                if (g.kind==='delivery') s.deliveryApproval=proof;
                if (g.kind==='fee') {
                  guard(Number.isSafeInteger(event.maxCostMicros) && event.maxCostMicros>=0 &&
                    event.maxCostMicros<=s.meter.limit.maxCostMicros,'APPROVAL_REQUIRED');
                  s.feeApproval={proof,maxCostMicros:event.maxCostMicros,expiresAt:event.expiresAt};
                  resumeMessageId=g.messageEventId;
                }
                if (g.kind==='clarify') guard(event.resolved===true,'APPROVAL_REQUIRED');
                s.gates.shift();
              }
              s.userGate=s.gates[0] || null;
              if (!s.userGate) {
                s.state=g.kind==='fee' && !s.pendingDecision ? (s.plan?'READY':'IDLE') : 'DECISION';
                if (s.pendingDecision) s.pendingDecision.requiresUser=false;
              }
            }
          }
          // A draft requested against a previous gate cannot act after the user's decision.
          for (const w of s.wakeQueue) {
            if (w.status==='pending' && w.scope==='draft') consumeWake(s,events,w,'superseded');
          }
          s.generation++;
          s.userApprovalRefs[authorizationId]={eventId,scope:event.scope,proof,option,expiresAt:event.expiresAt};
          if (event.patch) {
            guard(option==='revise' && ['bom','route'].includes(event.patch.kind),'SCOPE_DENIED');
            const request={v:1,action:'revise',projectId,taskId,args:event.patch,expectedRevision:s.revision,idempotencyKey:authorizationId};
            guard(validateCanonicalRequest(request));
            const meta={actor:'user',idempotencyKey:authorizationId,requestDigest:digest(request)};
            const out=await writeAction(tx,context,request,meta,events);
            delete s.idempotency[authorizationId];
            data.revisionResult=out.data;
            // A confirmed edit never doubles as production approval.
            if (s.pendingDecision && !s.userGate) {
              gate(s,'production','确认修订后的方案？');
              s.pendingDecision.requiresUser=true;
            }
          }
          wake={eventId:resumeMessageId??eventId,decisionId:s.pendingDecision?.decisionId};
          production=true;
        }
      }
      const result={ok:true,eventId,...data,seq:s.lastSeq+1,revision:s.revision+Number(production),replayed:false};
      s.trustedEvents[eventId]={hash,answer:result};
      commit(type,production,{wake,actor:context.source==='ui'?'user':'host'},events);
      return result;
    });
    if (event.type==='TaskForked') {
      const parent=await ledger.state(),fork=parent.forks[answer.taskId];
      const child=createMasterLedger({...options,taskId:answer.taskId,...fork,inputs:refs,continuous:false,imageApiLimitMicros:undefined,tokenBudgetCheck:undefined});
      await child.transaction(({s,commit})=>{
        if (s.historyRef) return;
        s.forkScope={partIds:fork.partIds,sequence:fork.sequence,wholeViews:parent.plan.wholeViews};
        s.policy={...parent.policy,automaticProduction:false,autoAdvance:false,feeAuthorized:false,deliveryAuthorized:false};
        s.policyDigest=digest(s.policy);
        s.settings=parent.settings;
        s.settingsDigest=parent.settingsDigest;
        s.workspaceKey=parent.workspaceKey;
        s.semanticDigest=parent.semanticDigest;
        s.bom=parent.bom;
        s.activeBomId=parent.activeBomId;
        s.heads[s.activeBomId]=parent.heads[s.activeBomId];
        s.proportionStamp=parent.proportionStamp;
        s.skillVersions=parent.skillVersions;
        s.selected.root=s.activeBomId;
        for (const [key,id] of Object.entries(parent.bindings)) {
          const h=parent.heads[id];
          if (!h.passed || (h.stage!=='whole_views' && !fork.partIds.includes(h.partId))) continue;
          s.heads[id]=h;
          const proof=parent.bindingProofs?.[id];
          if (proof) {
            (s.bindingProofs??={})[id]=proof;
            if (parent.bindingSkills?.[id]) (s.bindingSkills??={})[id]=parent.bindingSkills[id];
            s.heads[proof.origin]=parent.heads[proof.origin];
          }
          if (parent.strategies[key]) s.strategies[key]=parent.strategies[key];
          s.audits[id]=parent.audits[id];
          if (parent.details?.[id]) (s.details??={})[id]=parent.details[id];
          if (parent.auditRefs?.[id]) (s.auditRefs??={})[id]=parent.auditRefs[id];
          const route=parent.plan.routes[h.partId];
          if (h.stage==='whole_views' || route.indexOf(h.stage)<route.indexOf(fork.sequence[0])) s.bindings[key]=id;
        }
        s.inherited=Object.keys(s.heads);
        s.parentPolicyDigest=parent.policyDigest;
        s.historyRef=fork;
        for (const head of fork.start) s.heads[head.id]=head;
        commit('ForkAttached',true,{wake:{eventId:event.eventId}});
      });
    }
    return answer;
  }

  function canDeferParts(s,resume=false) {
    return autoAdvance && !s.forkScope && !confirmEachStage && !s.userGate && (!s.pauseMode || resume) &&
      !s.inputApproval && (!s.pauseBudgetIssue || resume && s.pauseBudgetIssue==='stage') &&
      s.plan?.partIds.length>1 && s.inputDigest===s.observedDigest &&
      !Object.values(s.externalEffects).some(e=>['intent','submitted','unknown'].includes(e.status));
  }
  const invalidViewAudit=j=>j.partId && j.kind==='audit_only' && j.status==='failed' &&
    (j.stage==='part_views' || j.viewChecks?.length) && ['AUDIT_MISSING','AUDIT_INVALID'].includes(j.errorCode);
  const viewFailure=j=>j.stage==='part_views' && j.kind!=='mirror' && j.status==='failed' &&
    (['QUALITY_FAILED','NO_PROGRESS'].includes(j.errorCode) || j.budgetIssue==='stage');
  // This runs on the executor's failure *before* host validation. Never
  // downgrade verification errors, an unresolved send or a paid operation.
  function localWorkerFault(s,op,j,result) {
    if (!op.pipeline || op.unknown || !j.partId || !s.settings.localModelingOnly ||
        s.track!=='cli' || options.workerTrack!=='cli' || result.ok || result.unknown || result.head ||
        !['INTERNAL','PROVIDER_UNAVAILABLE','RUNTIME_INCOMPATIBLE'].includes(result.code) ||
        s.inputDigest!==s.observedDigest || s.inputApproval || s.pauseMode || s.userGate) return;
    const effects=Object.values(s.externalEffects).filter(e=>e.jobId===j.jobId);
    if (effects.some(e=>e.inputDigest!==s.inputDigest || e.sourceId!==j.sourceId ||
        e.feeId || e.providerRef || e.createdOpId)) return;
    if (j.kind==='audit_only' && result.code==='INTERNAL' &&
        s.bindings[stageKey(j.partId,j.stage)]===j.sourceId && s.audits[j.sourceId]==='missing' &&
        !s.heads[j.sourceId]?.hardVeto && effects.every(e=>/^review-\d+$/.test(e.step) &&
          e.status==='failed' && (!e.resultDigest || e.resultDigest===digest(null)))) return result.code;
    if (j.kind!=='produce') return;
    if (j.stage==='clay' && result.code==='INTERNAL' && !effects.length) return result.code;
    if (!['part_design','part_views'].includes(j.stage)) return;
    if (result.code==='RUNTIME_INCOMPATIBLE' && !effects.length) return result.code;
    // No output is not proof that the request was never sent. Isolate this
    // branch, but never automatically generate a replacement for it.
    if (result.code==='PROVIDER_UNAVAILABLE' && effects.length &&
        effects.every(e=>/^image_cli-\d+$/.test(e.step) && e.status==='settled' && e.imageFailure==='no_image'))
      return result.code;
  }
  function canHold(s,j) {
    const key=stageKey(j.partId,j.stage);
    if (!s.branches[key] || j.status!=='failed' || !localPartFailure(j)) return false;
    if ((viewFailure(j) || invalidViewAudit(j)) && !s.stageEdits?.[key]) return true;
    // Keep the exact edit and its evidence pinned, including a failed typed
    // clay revision. A held edit must never run again just because a lane freed.
    return (s.operations[j.operationId]?.pipeline || automatic) &&
      s.plan.routes[j.partId]?.every(stage=>!tripoStages.includes(stage));
  }
  const eligibleParts=(s,partIds)=>compileJobs(s,{partIds},{uuid:()=>null}).length>0;
  function holdParts(s,jobs) {
    for (const {stage,partId,operationId,jobId} of jobs) {
      const branch=s.branches[stageKey(partId,stage)];
      if (stage==='part_views') branch.heldView={operationId,jobId};
      else branch.heldPart={operationId,jobId};
    }
  }
  // Upgrades never wake a paused project. A trusted Resume can park an old
  // stop and continue its peers without resetting the evidence or attempts.
  function resumablePartPeers(s) {
    const d=s.pendingDecision;
    if (!canDeferParts(s,true) || !['BATCH_EXCEPTION','STALE'].includes(d?.kind) || d.requiresUser ||
        s.revisionOnly || s.activeOperationId || s.intent!=='production' ||
        d.evidenceDigest!==evidenceDigest(s,d.evidence)) return;
    const cause=s.wakeQueue.find(w=>w.decisionId===d.decisionId && w.operationId);
    const prior=decisionOperation(s)??s.operations[cause?.operationId];
    const failed=prior?.jobs.filter(j=>j.status==='failed');
    if (!failed?.length || !failed.every(j=>canHold(s,j) &&
        (!j.headId || s.bindings[stageKey(j.partId,j.stage)]===j.headId) &&
        (j.stale>=2 || j.budgetIssue==='stage' || repairBlock(s,j.stage,[j.partId]) ||
          ['TIMEOUT','WORKER_FAILED','AUDIT_INVALID','AUDIT_MISSING'].includes(j.errorCode)))) return;
    const partIds=s.plan.partIds.filter(id=>!failed.some(j=>j.partId===id));
    const peers=compileJobs(s,{partIds},{uuid:()=>null});
    if (automatic && !prior.pipeline && !failurePins(d.evidence)) {
      // An older build could leave a timed-out sibling behind a subsequent
      // stall. Only pin its last attempt on the exact same inputs and plan.
      const jobs=new Map(Object.values(s.operations).flatMap(op=>(op.jobs??[]).map(j=>[j.jobId,j])));
      for (const peer of peers) {
        const last=jobs.get(s.branches[stageKey(peer.partId,peer.stage)]?.jobIds?.at(-1));
        if (last?.errorCode==='TIMEOUT' && last.epoch===s.epoch && last.baseDigest===peer.baseDigest &&
            last.sourceId===peer.sourceId && canHold(s,last)) failed.push(last);
      }
    }
    if (peers.some(peer=>!failed.some(j=>j.partId===peer.partId))) return failed;
  }

  // Keep failed parts bound (and unapproved) while unrelated work runs.
  // Store only the original job pins on the branch. The normal dependency
  // invalidation paths then remove the hold together with the obsolete head.
  function deferParts(s,op,end) {
    const failures=op.jobs.filter(j=>j.status==='failed');
    const branch=j=>s.branches[stageKey(j.partId,j.stage)];
    // A clean local CLI exit without output gets at most one new ticket
    // on the same source. Keep the original receipt and all metered usage.
    // This handoff only applies to a delegated, full-scope local run.
    const retryLocal=op.pipeline && op.until==='next_milestone' && !s.revisionOnly &&
      op.partIds.length===s.plan.partIds.length && op.grantedJobs>op.claimed &&
      s.meter.limit.maxCostMicros===0 && remainingQuota(s.meter,'activeMs')>0;
    const parked=failures.filter(j=>{
      if (!retryLocal || j.localFault!=='INTERNAL' || j.geometryEdit ||
          s.stageEdits?.[stageKey(j.partId,j.stage)] || branch(j).retriedSource===j.sourceId ||
          s.progress[stageKey(j.partId,j.stage)]?.blocked ||
          remainingQuota(s.meter,'jobs')<(j.kind==='audit_only'?1:2)) return true;
      const {used,limit}=attemptInfo(s,j);
      if (used>=limit) return true;
      const [next]=compileJobs(s,{partIds:[j.partId]},{uuid:()=>null});
      if (next?.sourceId!==j.sourceId || next.kind!==j.kind || next.stage!==j.stage) return true;
      branch(j).retriedSource=j.sourceId;
      return false;
    });
    holdParts(s,parked);
    const held=heldPartJobs(s);
    if (!held.length && parked.length===failures.length) return;
    // Probe dependencies only. Actual dispatch must still pass the ordinary
    // budget, user, lineage, capability and fee checks on the next wake.
    if (eligibleParts(s,s.plan.partIds)) {
      end.evidence=null;
      end.reasons=[];
      s.state='READY';
      return;
    }
    // A sibling that still has a repair available needs its own decision.
    // Never include an exhausted branch in that approval or repair budget.
    const retry=held.filter(j=>j.headId && j.errorCode==='QUALITY_FAILED' &&
      !s.stageEdits?.[stageKey(j.partId,j.stage)] && !repairBlock(s,j.stage,[j.partId]));
    const ready=retry.length?retry:held;
    const pins=ready.map(j=>heldPartPin(branch(j)));
    for (const j of ready) {
      delete branch(j).heldView;
      delete branch(j).heldPart;
    }
    if (ready.length===failures.length && ready.every(j=>j.operationId===op.operationId)) return;
    const stalled=ready.filter(j=>j.stage==='part_views' && j.stale>=2).map(j=>j.partId);
    const succeeded=s.plan.partIds.filter(id=>s.plan.routes[id].every(stage=>boundHead(s,id,stage)?.passed));
    const pinsKey=ready.every(j=>j.stage==='part_views')?'viewFailures':'partFailures';
    end.evidence={kind:'BATCH_EXCEPTION',failed:ready.map(j=>j.partId),[pinsKey]:pins,
      heads:ready.flatMap(j=>j.headId?[s.heads[j.headId]]:[]),succeeded,reusable:succeeded,
      ...(stalled.length && {partViewStalls:stalled}),unstarted:[],comparisons:[],options:['revise','advance','pause']};
    end.reasons=[...new Set(ready.map(j=>j.errorCode))];
    s.state='DECISION';
  }

  async function finish(tx,op,events) {
    const {s}=tx;
    if (op.pipeline && op.until==='next_milestone') {
      const oldLength=op.jobs.length;
      refillPartJobs(s,op,schedule);
      const added=op.jobs.slice(oldLength);
      if (added.length && options.checkDispatch) {
        try {
          const ready=await checkedBatch(op,added,await imagePolicy(s));
          if (ready!==added) op.jobs.splice(oldLength,added.length,...ready);
        }
        catch {
          // Keep the completed work. The next explicit dispatch runs the
          // normal preflight, including prompts for any newly required fee.
          op.jobs.length=oldLength;
          op.until='one_stage';
        }
      }
    }
    const deferPartFailures=!op.unknown && canDeferParts(s) && op.jobs.every(j=>j.status!=='failed' || canHold(s,j));
    const end=evaluateMilestone(s,op,{...schedule,deferPartFailures});
    if (!end) return null;
    if (deferPartFailures && (!end.evidence || ['STALE','BATCH_EXCEPTION'].includes(end.evidence.kind)))
      deferParts(s,op,end);
    // Once no independent work remains, present the actual stalled parts.
    // The last successful sibling may own this wake, not the failed operation.
    const pins=failurePins(end.evidence);
    const rejectedJobs=pins?heldPartJobs(s,pins):op.jobs.filter(j=>j.status==='failed');
    if (end.evidence && !s.pauseMode && !op.unknown && (end.evidence.partViewStalls?.length ||
        rejectedJobs.some(j=>j.stale>=4 || deferPartFailures &&
          (j.localFault || ['TIMEOUT','WORKER_FAILED','AUDIT_INVALID','AUDIT_MISSING'].includes(j.errorCode)))))
      pause(s,'drain',events);
    if (s.pauseMode) s.pauseGateId ??= uuid();
    const e=end.evidence;
    if (e?.kind==='DELIVERY_READY') {
      if (['part_design','part_views'].includes(s.target)) end.evidence=null;
      else {
        if (s.forkScope || e.components.length<s.bom.parts.length) e.scope='partial';
        const assembly=s.heads[s.bindings[stageKey(null,'assembly')]];
        const final=s.heads[s.bindings[stageKey(null,'final')]];
        const needsFinal=s.target==='final' || s.plan.requireFinal;
        if (needsFinal && !final?.passed) {
          delete e.candidate;
          delete e.projectDigest;
          if (e.components.length>1 && !assembly?.passed) {
            Object.assign(e,{phase:'join',expectedPartIds:s.plan.partIds,joinDigest:digest(e.components)});
            delete e.source;
          } else Object.assign(e,{phase:'final',source:assembly || e.components[0].head});
        }
        if (final?.passed && needsFinal) e.candidate=final;
        try {
          guard(e.components.every(c=>c.head.passed && s.selected[c.partId]===c.head.id),'JOIN_MISMATCH');
          if (options.deliveryEvidence) await options.deliveryEvidence(s,e,tx.projectTx);
          s.rootPhase=null;
        } catch (error) {
          end.reasons=[publicError(error).code];
          end.evidence={kind:'BATCH_EXCEPTION',succeeded:[],failed:s.plan.partIds,unstarted:[],reusable:[],
            heads:e.components.map(c=>c.head),comparisons:[],options:['revise','pause']};
          op.state='failed';
          op.errorCode=end.reasons[0];
        }
      }
    }
    events.push({type:'OperationSettled',operationId:op.operationId,state:op.state});
    // Stop at the actual rejection instead of creating an unclaimable job or
    // endlessly repeating the same projection in continuous mode.
    const job=op.jobs[0];
    const review=autoAdvance && !s.pauseMode && !s.userGate && e?.kind==='BATCH_EXCEPTION' &&
      op.jobs.length===1 && draftFailure(s,job);
    const wholeRejected=autoAdvance && !s.forkScope && !s.userGate && job?.stage==='whole_views' &&
      job.status==='failed' && ['QUALITY_FAILED','NO_PROGRESS'].includes(job.errorCode);
    const exhausted=wholeRejected && repairBlock(s,job.stage,[job.partId]);
    const stalled=review && recordDraftRejection(s,job,review);
    if (stalled) {
      e.draftStall=stalled;
      end.reasons.push('NO_PROGRESS');
    }
    const wake=end.evidence ? handoff(tx,end.evidence,end.reasons,events,op.operationId) : {operationId:op.operationId};
    // A new batch cannot repair a changed workspace. Preserve the failed
    // decision and let the ledger suppress its wake until explicit resume.
    if (autoAdvance && s.state==='DECISION' && !s.pauseMode && !s.userGate && !op.unknown &&
        end.reasons.includes('INPUT_CHANGED')) {
      pause(s,'drain',events);
      return wake;
    }
    if (autoAdvance && !s.forkScope && !s.userGate && !op.unknown && !s.pauseBudgetIssue &&
        ['STALE','BATCH_EXCEPTION'].includes(e?.kind)) {
      // An unusable sheet has no checkpoint for a pinned repair. Wait for
      // the user instead of consuming another image on the same request.
      const rejected=rejectedJobs.filter(viewFailure);
      const parts=[...new Set(rejected.map(j=>j.partId))];
      // Every replacement must also fit its independent audit.
      const required=2*parts.length;
      const capped=rejectedJobs.find(j=>j.budgetIssue==='stage');
      const limit=capped?attemptInfo(s,capped):repairBlock(s,'part_views',parts);
      if (limit || remainingQuota(s.meter,'jobs')<required) {
        pauseForRepair(s,events,limit,required);
        s.pendingReasons=[...new Set([...end.reasons,'BUDGET_EXHAUSTED'])];
      } else if (!s.pauseMode && (rejected.some(failedPartSheet) || rejectedJobs.some(invalidViewAudit))) pause(s,'drain',events);
    }
    const imageStop=autoAdvance && !s.pauseMode && !s.userGate && e?.kind==='BATCH_EXCEPTION' &&
      op.jobs.some(j=>j.status==='failed' && stopImageRetries(s,j));
    if (imageStop || stalled || exhausted || op.reviewRetry && reviewBatch(s,op) || op.imageRetry && retryableCliImages(s,op))
      pause(s,'drain',events);
    if (exhausted) {
      s.pendingReasons=[...end.reasons,'BUDGET_EXHAUSTED'];
      s.pauseBudgetIssue='stage';
      s.pauseStageBudget={...exhausted,lastError:job.errorCode,...(review && {view:review.view,area:review.issues[0]})};
    }
    return wake;
  }
  function jobBranch(s,job) {
    return s.branches[stageKey(job.partId,job.stage)] ??= {partId:job.partId,runId:uuid(),sequence:[job.stage],
      headId:null,pending:[job.stage],seen:[],best:null,stale:0,auditRefs:[],jobIds:[]};
  }
  const skippedPart=Symbol('skippedPart');
  const onlyPaintChanged=(s,job,error)=>error.code==='INPUT_CHANGED' && error.field==='coloringThreshold' &&
    s.settings.localModelingOnly===true && ['coloring','material'].includes(job.stage);
  async function claim(operationId,token,opts) {
    // A blocked stage was never charged. Claim the next part in a fresh
    // transaction even when this was the last free lane and none are running.
    let result;
    do { result=await claimNext(operationId,token,opts); } while (result===skippedPart);
    return result;
  }
  async function claimNext(operationId,token,{waitForSettlement=false}={}) {
    return ledger.transaction(async tx=>{
      const {s,commit}=tx;
      guard(!retired,'STALE_EPOCH');
      const op=s.operations[operationId];
      if (!token && (!op || op.closed || op.claimed>=op.grantedJobs || s.activeOperationId!==operationId)) return null;
      assertProjectWritable(projectDir);
      const next=token || nextQueuedJob(s,op);
      if (!next) return null;
      guard(next.operationId===operationId,'INVALID_STATE');
      const queued=op.jobs.find(j=>j.jobId===next.jobId);
      // A custom executor can still require exclusive access. Normal Blender
      // jobs coordinate the protected script window inside the worker instead.
      if (queued && options.exclusiveJob && op.jobs.some(j=>j.status==='running' &&
          (options.exclusiveJob(j) || options.exclusiveJob(queued)))) {
        guard(!token,'BUSY');
        return null;
      }
      try {
        if (queued?.kind==='audit_only') {
          const h=s.heads[queued.sourceId];
          guard(h && !h.hardVeto && s.audits[h.id]==='missing','AUDIT_INVALID');
          queued.auditKey=digest([h.id,h.digest,s.policyDigest,h.auditKind??'audit']);
        }
        const bounds=queued && checkSkillMetrics(s.plan.constraints,queued.partId,queued.stage);
        if (queued && options.beforeClaim) await options.beforeClaim(s,queued,tx.projectTx);
        if (s.feeApproval) guard(Date.parse(s.feeApproval.expiresAt)>now() &&
          s.meter.used.costMicros+s.meter.reserved.costMicros+(queued?.upperBound?.costMicros??0)<=s.feeApproval.maxCostMicros,
          'BUDGET_EXHAUSTED');
        const availableSlots=options.availableSlots?.() ?? 8;
        const job=claimJob(s,next,{settings,availableSlots,
          stageLimit:options.stageLimit?.(next),now:tx.tick()});
        // Keep display timing on the ledger record, outside the worker ticket.
        queued.startedAt=new Date(now()).toISOString();
        queued.startedActiveMs=s.meter.used.activeMs;
        if (job.kind==='produce' && job.stage==='whole_views')
          job.viewConcurrency=effectiveParallel(s.meter.limit,settings,availableSlots);
        if (bounds && job.kind!=='audit_only') {
          const {sources,...limits}=bounds;
          job.limits=limits;
        }
        if(options.prepareTicket) options.prepareTicket(job,s);
        jobBranch(s,job).jobIds.push(job.jobId);
        commit('JobReserved',true,{operationId,jobId:job.jobId});
        return job;
      } catch (e) {
        if (e.code==='BUSY' && !token) return null;
        if (!['BUDGET_EXHAUSTED','AUDIT_INVALID','ARTIFACT_CORRUPT','INPUT_CHANGED','QUALITY_FAILED','CONSTRAINT_CONFLICT'].includes(e.code)) throw e;
        // A sibling's upper bound is not its bill. Let it settle and retry
        // the untouched ticket before declaring a cumulative limit exhausted.
        if (waitForSettlement && !token && e.code==='BUDGET_EXHAUSTED' && queued?.status==='queued' &&
            s.meter.reserved[e.field]>0 && op.jobs.some(j=>j.status==='running') &&
            queued.upperBound[e.field]<=remainingQuota(s.meter,e.field)+s.meter.reserved[e.field]) return null;
        const actual=op.jobs.find(j=>j.jobId===next.jobId);
        actual.status='failed'; actual.errorCode=e.code;
        if (e.code==='BUDGET_EXHAUSTED' && e.field==='stage_attempts') {
          actual.budgetIssue='stage';
        }
        if (op.pipeline && localPartFailure(actual)) jobBranch(s,actual);
        // A coloring review sorts ahead of new clay. A paint-only settings
        // edit must not close the grant on the still valid upstream jobs.
        const paintOnly=onlyPaintChanged(s,actual,e);
        const skip=op.pipeline && (canHold(s,actual) || paintOnly) && !s.pauseMode && !s.userGate;
        if (!skip) op.closed=true;
        if (actual.budgetIssue==='stage' && autoAdvance && !skip && !(canHold(s,actual) && canDeferParts(s)))
          s.pauseMode??='drain';
        const events=[],wake=await finish(tx,op,events);
        commit(e.code==='BUDGET_EXHAUSTED'?'BudgetExhausted':'JobBlocked',true,{operationId,wake},events);
        if (token) throw e;
        return skip && !op.closed?skippedPart:null;
      }
    });
  }
  async function settle(job,result) {
    return ledger.transaction(async tx=>{
      const {s,commit}=tx;
      const op=byId(s.operations,job.operationId);
      guard(!retired && job.epoch===s.epoch,'STALE_EPOCH');
      if (Object.values(s.externalEffects).some(e=>e.jobId===job.jobId && e.status==='unknown')) result={unknown:true};
      const localFault=localWorkerFault(s,op,job,result);
      let paintOnly=false;
      if (result.ok && options.verifyJob) {
        try { result=await options.verifyJob(s,job,result,tx.projectTx); }
        catch (error) {
          paintOnly=onlyPaintChanged(s,job,error);
          result={ok:false,code:publicError(error).code,usage:result.usage};
        }
      }
      const h=result.head;
      const metrics=result.metrics??(result.faces!=null || result.quadRatio!=null?result:h);
      if (result.ok && h && job.partId) {
        try { checkSkillMetrics(s.plan.constraints,job.partId,job.stage,metrics); }
        catch (e) { result={ok:false,code:publicError(e).code,usage:result.usage}; }
      }
      if (result.ok && h && (h.hardVeto || result.hardVeto || h.pendingStages?.length || result.pendingStages?.length)) {
        result={...result,head:{...h,passed:false},missingAudit:false};
      }
      if (result.ok && result.missingAudit && (result.corruptAudit || result.sourceTrusted===false))
        result={ok:false,code:'AUDIT_INVALID',usage:result.usage};
      const item=settleJob(s,job,result,{now:tx.tick(),workerTrack:options.workerTrack,localFault,paintOnly});
      if (Number.isFinite(item.startedActiveMs))
        item.durationMs=Math.max(0,s.meter.used.activeMs-item.startedActiveMs);
      releaseUnsentAttempt(s,item);
      if (item.headId) {
        const head=s.heads[item.headId];
        if (s.plan.constraints && (metrics?.faces!=null || metrics?.quadRatio!=null)) (s.meshMetrics??={})[head.id]={faces:metrics.faces??null,quadRatio:metrics.quadRatio??null};
        if (h.hardVeto || result.hardVeto) head.hardVeto=true;
        if (result.auditKind) head.auditKind=result.auditKind;
        if (result.detail) (s.details??={})[head.id]=result.detail;
        if (result.auditRef) (s.auditRefs??={})[head.id]=result.auditRef;
        const previous=s.bindingProofs?.[head.id];
        if (head.passed || result.missingAudit || (previous && result.auditRef))
          (s.bindingProofs??={})[head.id]=bindingProof(s,head,previous?.origin);
        if (result.missingAudit && !op.pipeline) op.until='one_stage';
      }
      if (op.phase) s.rootPhase=op.phase;
      if (result.missingAudit && ['assembly','final'].includes(job.stage)) {
        op.closed=true;
        op.until='one_stage';
      }
      const pendingReview=job.kind==='audit_only' && (paintOnly && item.errorCode==='INPUT_CHANGED' ||
        item.localFault==='INTERNAL' || interruptedReview(s,item) || missingMirrorReview(s,item));
      if (job.kind==='audit_only' && item.status==='failed' && !item.headId && !pendingReview) {
        s.audits[job.sourceId]='failed';
        s.heads[job.sourceId].passed=false;
        if (item.errorCode==='AUDIT_INVALID') s.heads[job.sourceId].hardVeto=true;
      }
      const key=stageKey(job.partId,job.stage),branch=s.branches[key],g=s.progress[key];
      // A scheduler-selected edit only covers its own audit. A later veto
      // may target another direction. A user's lock survives failed audits.
      if (item.headId && (s.heads[item.headId].passed ||
          job.kind==='audit_only' && s.stageEdits?.[key]?.auditRedraw)) delete s.stageEdits?.[key];
      branch.headId=item.headId ?? (pendingReview?job.sourceId:null);
      if (item.headId) delete branch.draftRejections;
      if (g) Object.assign(branch,{seen:g.seen,best:g.best,stale:g.stale});
      if (s.heads[item.headId]?.passed) branch.pending=[];
      if (result.comparison) (op.comparisons ??=[]).push(result.comparison);
      const events=[],wake=await finish(tx,op,events);
      commit('JobSettled',true,{operationId:op.operationId,jobId:job.jobId,wake},events);
      if (item.stale>=2) feedback(s,{stage:job.stage});
      return item;
    });
  }

  // Reserve each outbound subrequest from its job's bound. Unknown sends remain frozen.
  async function effect(job,step,upper,send,details={}) {
    const effectId=uuid();
    const api=options.accountApi && (step.startsWith('review-')?options.track:options.workerTrack)!=='cli' && /^(builder|review)-\d+$/.test(step);
    const builder=api && step.startsWith('builder-');
    const viewReview=/^review-\d+$/.test(step) && (job.stage==='whole_views' && job.kind==='produce' ||
      job.kind==='audit_only' && ['whole_views','part_design','part_views'].includes(job.stage));
    if(api) upper={...upper,tokens:Math.max(upper.tokens??0,32768)};
    const imageApi=options.accountApi && /^image-\d+$/.test(step);
    const feeId=api||imageApi?uuid():null;
    let maxCostMicros=0,used=false,reported;
    async function reserveFee(s,costMicros) {
      guard(costMicros<=await remainingCost(s),'BUDGET_EXHAUSTED');
      guard(maySpend(s,costMicros),'APPROVAL_REQUIRED');
      reserveBudget(s,feeId,{costMicros});
      maxCostMicros=costMicros;
    }
    async function take({images,tokens,costMicros}) {
      guard(!used && images<=upper.images && tokens<=upper.tokens,'BUDGET_EXHAUSTED');
      await ledger.transaction(async ({s,commit})=>{
        guard(!retired && job.epoch===s.epoch && s.state==='RUNNING' &&
          s.externalEffects[effectId]?.status==='intent','STALE_EPOCH');
        await reserveFee(s,costMicros);
        commit('BudgetReserved',false,meta);
      });
      used=true;
      return {maxCostMicros,settle:outcome=>{reported={...outcome,images};}};
    }
    const meta={operationId:job.operationId,jobId:job.jobId};
    let prepared;
    await ledger.transaction(async ({s,commit})=>{
      guard(!retired && job.epoch===s.epoch && s.activeOperationId===job.operationId && s.state==='RUNNING' &&
        s.operations[job.operationId].jobs.some(j=>j.jobId===job.jobId && j.status==='running'),'STALE_EPOCH');
      guard(remainingQuota(s.meter,'activeMs')>0,'BUDGET_EXHAUSTED');
      assertProjectWritable(projectDir);
      guard(!s.externalEffects[effectId] && !Object.values(s.externalEffects).some(e=>e.jobId===job.jobId && e.step===step),'IDEMPOTENCY_CONFLICT');
      if (builder) {
        // The builder shares one token/image allowance across its tool loop.
        // The provider still checks the full request bound in take() before fetch.
        const left=s.reservations[job.jobId]?.amount;
        guard(left,'INVALID_STATE');
        upper={...upper,tokens:Math.min(upper.tokens,left.tokens??0),images:Math.min(upper.images,left.images??0)};
      }
      reserveBudget(s,effectId,upper,job.jobId);
      // A production image effect invokes exactly one hosted image request.
      if (imageApi && s.meter.imageApi) {
        // An earlier routing check may be stale when siblings dispatch together.
        // This failure is before send and can use a configured CLI fallback.
        guard((await effectiveMeter(s)).imageApi.availableMicros>=imageFeeMicros,'BUDGET_EXHAUSTED','image_api');
        reserveImageFee(s,feeId,imageFeeMicros);
        maxCostMicros=imageFeeMicros;
      } else if (imageApi) await reserveFee(s,imageFeeMicros);
      s.externalEffects[effectId]={effectId,...(feeId && {feeId}),jobId:job.jobId,step,attempt:1,inputDigest:s.inputDigest,
        ...(/^image(?:_cli)?-\d+$/.test(step) && imageRouteIds.includes(details.imageRoute) && {
          imageRoute:details.imageRoute,imageStarted:now(),
          ...(job.stage==='whole_views' && job.roles?.includes(details.imageView) && {imageView:details.imageView})}),
        requestDigest:details.requestDigest??digest([step,job.baseDigest]),sourceId:details.sourceId??job.sourceId??null,
        selectedModelId:details.selectedModelId??null,intentDigest:digest([job.baseDigest,step,upper,details]),
        status:'intent',createdOpId:null,providerRef:null,resultDigest:null};
      prepared=s.externalEffects[effectId].intentDigest;
      commit('EffectIntent',false,meta);
    }).catch(async error=>{
      // Only this invocation can prove send() has not been entered. The
      // intent may already be durable despite a later local write failure.
      // A crash or a send failure must still use normal unknown recovery.
      if (prepared) await ledger.transaction(({s,commit})=>{
        const e=s.externalEffects[effectId],child=s.reservations[effectId];
        if (retired || job.epoch!==s.epoch || s.activeOperationId!==job.operationId ||
            e?.status!=='intent' || e.jobId!==job.jobId || e.step!==step || e.intentDigest!==prepared ||
            e.createdOpId || e.providerRef || e.resultDigest || child?.parentId!==job.jobId || child.unknown ||
            s.reservations[job.jobId]?.unknown!==false) return;
        if (imageApi) releaseReservation(s,feeId);
        settleBudget(s,effectId,{},false,{reuseParent:true});
        e.status='not_sent';
        e.resultDigest=digest(null);
        commit('EffectSettled',false,meta);
      });
      throw error;
    });
    const submitted=createdOpId=>ledger.transaction(({s,commit})=>{
      guard(!retired && s.epoch===job.epoch,'STALE_EPOCH');
      const e=s.externalEffects[effectId];
      if (e.createdOpId===createdOpId && e.status==='submitted') return;
      guard(e.status==='intent' && typeof createdOpId==='string' && createdOpId.trim(),'OUTCOME_UNKNOWN');
      e.status='submitted'; e.createdOpId=createdOpId;
      commit('EffectSubmitted',false,meta);
    });
    let outcome;
    try {
      outcome=api?await apiPermits.run(take,send,effectId,submitted):await send(effectId,submitted);
      if (outcome?.createdOpId) await submitted(outcome.createdOpId);
    } catch (e) {
      if (!api && viewReview && e.code==='AUDIT_INVALID' && e.reviewUsage)
        outcome={failed:true,code:e.code,usage:e.reviewUsage};
      // The native, tool-free reviewer has exited without a verdict. Charge
      // the full review allowance when usage was lost. No image was submitted
      // by this step and the candidate still has to pass independent review.
      else if (viewReview && options.track==='cli' && !feeId && !details.requiresId &&
          ['TIMEOUT','PROVIDER_UNAVAILABLE','AUDIT_INVALID'].includes(e.code))
        outcome={failed:true,code:'PROVIDER_UNAVAILABLE',usage:e.reviewUsage??upper};
      else outcome=api && !used ? {notSent:true,code:e.code} : {unknown:true};
    }
    await ledger.transaction(({s,commit})=>{
      guard(!retired && job.epoch===s.epoch,'STALE_EPOCH');
      const e=s.externalEffects[effectId];
      if (!outcome || details.requiresId && !e.createdOpId && !outcome.notSent) outcome={unknown:true};
      if(imageApi) settleBudget(s,feeId,outcome.unknown || outcome.notSent?{}:{costMicros:maxCostMicros},!!outcome.unknown);
      if(api) {
        const u=reported?.usage;
        const tokens=u?u.inputTokens+u.outputTokens:0;
        const cost=u?.costMicros??0;
        const unknown=used && (!reported || reported.unknown || tokens>upper.tokens || cost>maxCostMicros);
        if(used) settleBudget(s,feeId,{costMicros:Math.min(cost,maxCostMicros)},!!unknown);
        if(!used) outcome={notSent:true,code:outcome.code};
        else if(unknown) outcome={unknown:true};
        else outcome={...outcome,failed:!!(outcome.failed||outcome.unknown||reported.failed),unknown:false,
          usage:{modelRequests:1,tokens,images:reported.images}};
      }
      if (outcome.notSent && !builder) releaseReservation(s,effectId);
      else if (!api && viewReview &&
          outcome.usage?.tokens>upper.tokens && !outcome.unknown) {
        // A native reviewer can report more than the turn allowance after
        // it has run. Charge the entire actual use and stop before another send.
        settleWorkerBudget(s,effectId,outcome.usage,false);
        outcome={...outcome,failed:true,code:'BUDGET_EXHAUSTED'};
      }
      else settleBudget(s,effectId,outcome.usage ?? (outcome.unknown || outcome.notSent ? {} : upper),
        !!outcome.unknown,{reuseParent:builder || viewReview});
      e.status=outcome.unknown?'unknown':outcome.notSent?'not_sent':outcome.failed?'failed':'settled';
      e.resultDigest=digest(outcome.value??null);
      const draft=job.stage==='whole_views' && job.kind==='produce' && step==='draft-views';
      if (e.status==='settled' && /^image(?:_cli)?-\d+$/.test(step) && outcome.value?.generated===false)
        e.imageFailure=['503','429','quota',...imageStops].includes(outcome.value.reason)?outcome.value.reason:'no_image';
      if (draft && e.status==='settled' && outcome.value?.sourceId===job.sourceId && outcome.value.images?.front &&
          !outcome.value.role && job.roles.some(r=>!outcome.value.images[r])) e.partialViews=true;
      const geometry=job.stage==='whole_views' && job.kind==='produce' && job.auditRedraw && step==='view-geometry';
      if ((viewReview || draft || geometry) && e.status==='settled' && outcome.value?.passed===false) {
        const {role,sourceId,defects}=outcome.value;
        if (sourceId===job.sourceId && job.roles.includes(role) && Array.isArray(defects)) {
          const issues=[...new Set(defects.filter(d=>d?.role===role && viewAuditIssues.includes(d.area)).map(d=>d.area))];
          if (issues.length) {
            e.rejection={view:role,issues};
            if ((draft || geometry) && Array.isArray(outcome.value.rejectedRoles))
              e.rejectedRoles=job.roles.filter(k=>outcome.value.rejectedRoles.includes(k));
            if (geometry && !s.stageEdits?.['root:whole_views'] && !s.forkScope &&
                job.reuseViews && !job.viewEdit?.redrawBoxes &&
                outcome.value.base?.id===job.reuseViews.id && outcome.value.base.digest===job.reuseViews.digest &&
                job.roles.every(k=>outcome.value.images?.[k]==='measured-'+k+'.png' &&
                  validDigest(outcome.value.resources?.[outcome.value.images[k]]))) e.repairSet=true;
            e.issueKeys=viewIssueKeys(defects.filter(d=>d?.role===role && issues.includes(d.area)),[role]);
          }
        }
      }
      e.providerRef=outcome.providerRef??null;
      if (outcome.unknown) s.operations[job.operationId].closed=true;
      commit(outcome.unknown?'OutcomeUnknown':'EffectSettled',false,meta);
    });
    guard(!outcome.unknown,'OUTCOME_UNKNOWN');
    guard(!outcome.failed && !outcome.notSent,outcome.code??'WORKER_FAILED');
    return outcome.value;
  }

  // Explicit startup barrier. Reconciliation never invokes a submission endpoint.
  // Paint mode comes from project settings, never from an extra model field.
  async function changeColoring(mode) {
    guard(['tripo','blender'].includes(mode),'ROUTE_INVALID');
    return ledger.transaction(async tx=>{
      const {s,commit}=tx, events=[];
      guard(!retired && !s.forkScope && !s.activeOperationId && !s.userGate && !turns.size &&
        quiet.includes(s.state) && s.bom && s.plan && s.inputDigest===s.observedDigest,'INVALID_STATE');
      tx.assertProductionLease();
      await checkBom(s);
      const next={...s.settings,hardSurfaceColoring:mode};
      const prior={...s.plan};
      if (prior.allParts) delete prior.partIds;
      const plan=planFor(prior,s.bom.parts,next,s);
      dismiss(s,events);
      s.settings=next;
      s.settingsDigest=digest(next);
      s.rootPhase=s.deliveryApproval=s.feeApproval=s.productionApprovedBom=null;
      install(s,plan);
      const diff=await rebind(s,s.bindings);
      const wake=gateBom(tx,events);
      commit('PlanRevised',true,{wake},events);
      return diff;
    });
  }

  async function retire(runtime) {
    retired=true;
    previews.revoke();
    for (const view of media.values()) view.revoke();
    for (const control of [...turns.values(),...running.values()]) control.abort('lease_lost');
    await runtime?.close?.();
  }
  async function switchRuntime(runtime,{previous,profileId}={}) {
    await retire(previous);
    const caps=await runtime.capabilities();
    guard(caps.protocol===1 && caps.tools && ['api','cli'].includes(caps.track) && caps.model,'RUNTIME_INCOMPATIBLE');
    await recover();
    const result=await ledger.transaction(async tx=>{
      const {s,commit}=tx;
      guard(!s.activeOperationId && !terminal.includes(s.state),'INVALID_STATE');
      if (s.state!=='RECOVERING') {
        guard(s.inputDigest===s.observedDigest,'INPUT_CHANGED');
        await options.checkRecovery?.(s,tx.projectTx);
        for (const id of Object.values(s.bindings)) {
          const h=s.heads[id];
          if (h.passed && options.verifyBinding) await options.verifyBinding(s,h);
        }
      }
      s.epoch++;
      s.track=caps.track;
      s.runtimeProfileId=profileId??digest([caps.track,caps.model]);
      s.generation++;
      if (s.state==='READY' || s.state==='DECISION') {
        for (const w of s.wakeQueue) if (w.status==='pending') w.status='consumed';
      }
      previews.revoke();
      for (const view of media.values()) view.revoke();
      const wake=['READY','DECISION'].includes(s.state)?{eventId:uuid(),decisionId:s.pendingDecision?.decisionId??null}:null;
      commit('LeaseChanged',true,{wake});
      return s;
    });
    retired=false;
    return result;
  }
  // Older clients froze a completed CLI worker when its read-only view
  // review timed out. Reconcile only that single, closed job. Submissions,
  // paid calls and interrupted processes retain their ordinary recovery path.
  function recoverViewReview(tx,effects) {
    const {s,commit}=tx,d=s.pendingDecision;
    if (s.track!=='cli' || s.state!=='RECOVERING' || s.recoveryError || s.activeOperationId ||
        s.userGate || s.activity.running.length || effects.length!==1 || d?.kind!=='BATCH_EXCEPTION' ||
        d.reasons?.length!==1 || d.reasons[0]!=='OUTCOME_UNKNOWN') return false;
    const [e]=effects;
    if (e.status!=='unknown' || !/^review-\d+$/.test(e.step) || e.feeId || e.createdOpId ||
        e.providerRef || e.resultDigest!==digest(null) || e.inputDigest!==s.inputDigest) return false;
    const cause=s.wakeQueue.find(w=>w.decisionId===d.decisionId && w.operationId);
    const op=s.operations[cause?.operationId],job=op?.jobs[0];
    if (!op?.closed || op.state!=='unknown' || op.jobs.length!==1 || job.jobId!==e.jobId ||
        job.kind!=='produce' || job.stage!=='whole_views' || job.status!=='failed' ||
        job.epoch!==s.epoch || job.sourceId!==s.activeBomId || e.sourceId!==job.sourceId ||
        job.errorCode!=='OUTCOME_UNKNOWN') return false;
    const child=s.reservations[e.effectId],parent=s.reservations[job.jobId];
    if (!child?.unknown || child.parentId!==job.jobId || !parent?.unknown || parent.parentId ||
        Object.keys(s.reservations).length!==2 || child.amount.modelRequests!==1 ||
        child.amount.images<2 || child.amount.costMicros || child.amount.tripoCalls) return false;
    settleBudget(s,e.effectId,{...child.amount});
    // The previous host discarded the builder's usage on an unknown result.
    // Its CLI tool call ran once, while the unstarted views are still unused.
    const builder=options.workerTrack==='cli' && !Object.values(s.externalEffects).some(x=>
      x.jobId===job.jobId && x.step.startsWith('builder-'));
    settleBudget(s,job.jobId,builder?{modelRequests:Math.min(1,parent.amount.modelRequests??0),
      toolCalls:Math.min(1,parent.amount.toolCalls??0),tokens:parent.amount.tokens??0}:{});
    e.status='failed';
    op.unknown=false;
    op.state='failed';
    job.errorCode=op.errorCode='PROVIDER_UNAVAILABLE';
    const events=[];
    dismiss(s,events);
    s.state='DECISION';
    const wake=handoff(tx,d.evidence,[job.errorCode],events,op.operationId);
    pause(s,'drain',events);
    commit('Reconciled',true,{operationId:op.operationId,jobId:job.jobId,wake},events);
    return true;
  }
  // Host-only opt-in for an existing, idle modeling task. This is not a
  // scheduler tool. Keep the plan, job history, reservations and cost limits.
  // A user resume is still required before the next outbound request.
  async function enableContinuous() {
    return ledger.transaction(async tx=>{
      const {s,commit}=tx;
      if (s.meter.continuous) return s;
      guard(autoAdvance && s.intent==='production' && s.plan && s.activeBomId && !s.forkScope &&
        !s.userGate && !s.activeOperationId && !s.inputApproval && s.inputDigest===s.observedDigest &&
        ['PAUSED','DECISION'].includes(s.state) && !s.activity.running.length &&
        !s.wakeQueue.some(w=>w.status!=='consumed') && !s.revisionOnly,'INVALID_STATE');
      guard(!Object.values(s.externalEffects).some(e=>['unknown','submitted','intent'].includes(e.status)),'OUTCOME_UNKNOWN');
      const info=stageBudget(s);
      guard(info && ['produce','audit_only','mirror'].includes(info.kind) &&
        (!s.pendingDecision || s.pendingDecision.kind==='BATCH_EXCEPTION' && !s.pendingDecision.requiresUser &&
          s.pendingDecision.allowed.includes('advance') &&
          s.pendingDecision.reasons.every(code=>['BUDGET_EXHAUSTED','QUALITY_FAILED'].includes(code))),'INVALID_STATE');
      tx.assertProductionLease();
      await options.checkRecovery?.(s,tx.projectTx);
      const events=[];
      dismiss(s,events);
      s.meter.continuous=true;
      s.pauseBudgetIssue=null;
      s.pauseStageBudget=null;
      s.pauseRequiredJobs=null;
      pause(s,'drain',events);
      commit('ContinuousModelingEnabled',true,{actor:'user'},events);
      return s;
    });
  }
  async function recover({publicationOnly=false}={}) {
    const pending=await ledger.transaction(async tx=>{
      const {s,commit}=tx;
      await recoverPublicationBarrier(tx.projectTx,taskId,s.publication);
      if (publicationOnly && (!s.publication || s.publication.settled)) return {effects:[],exports:[]};
      const effects=Object.values(s.externalEffects).filter(e=>['submitted','intent','unknown'].includes(e.status));
      const exports=Object.values(s.operations).filter(o=>o.exportId && o.state==='accepted');
      const op=s.operations[s.activeOperationId];
      if (!publicationOnly && !s.publication && recoverViewReview(tx,effects)) return {effects:[],exports};
      const interrupted=op || s.publication && !s.publication.settled || effects.length || s.activity.running.length;
      if (!publicationOnly && !interrupted && s.state==='PAUSED' && s.pauseMode==='cancel') {
        // Older hosts froze even zero-value, childless tickets on cancel.
        const empty=Object.values(s.operations).filter(o=>o.closed && o.state==='cancelled')
          .flatMap(o=>o.jobs??[]).filter(j=>j.status==='cancelled' && j.epoch<s.epoch &&
            s.reservations[j.jobId]?.unknown && emptyJobTicket(s,j.jobId));
        for (const j of empty) settleBudget(s,j.jobId);
        if (empty.length) commit('Reconciled');
      }
      if (!publicationOnly && !interrupted && autoAdvance && !s.userGate && ['READY','DECISION','PAUSED'].includes(s.state)) {
        // Older CLI releases consumed the wake on timeout and left no way to
        // continue. Offer an explicit Resume without replaying on startup.
        if (unattendedDecision(s) || s.state==='DECISION' && !s.wakeQueue.some(w=>w.status!=='consumed') &&
            reviewBatch(s,decisionOperation(s))) {
          const events=[];
          pause(s,'drain',events);
          commit('Reconciled',true,{},events);
          return {effects:[],exports};
        }
        const released=Object.values(s.operations).filter(op=>op.closed).flatMap(op=>op.jobs??[])
          .filter(job=>releaseUnsentAttempt(s,job));
        if (released.length) {
          const events=released.map(job=>({type:'UnsentImageAttemptReleased',jobId:job.jobId}));
          // Older clients could consume Resume and leave an idle decision.
          // Offer a fresh explicit resume, never dispatch a job on load.
          const info=stageBudget(s);
          if (s.state==='DECISION' && info && info.used<info.limit && !s.wakeQueue.some(w=>w.status!=='consumed'))
            pause(s,'drain',events);
          commit('Reconciled',true,{},events);
        }
      }
      if (interrupted && !terminal.includes(s.state) && s.state!=='RECOVERING') {
        s.state='RECOVERING'; s.epoch++;
        s.activity.running=[]; s.activity.since=null;
        for (const w of s.wakeQueue) if(w.status==='claimed') w.status='consumed';
        commit('LeaseChanged',true);
      }
      if (interrupted && !op && !effects.length && !s.publication && s.state==='RECOVERING' && !s.recoveryError) {
        for (const row of Object.values(s.turns)) if (!row.ended) {
          row.ended=row.closed=true;
          for (const ref of row.reservations??[]) if (s.reservations[ref]) settleBudget(s,ref,{},true);
        }
        s.state=s.userGate?'WAITING_USER':s.pendingDecision?'DECISION':s.plan?'READY':'IDLE';
        commit('Reconciled');
      }
      if (s.publication && !s.publication.settled) {
        if (!s.recoveryError) {
          try { await finishPublication(tx,uuid()); }
          catch(error) { if (!s.recoveryError) throw error; }
        }
      } else if (op || effects.some(e=>e.status!=='unknown')) {
        for (const e of effects) {
          e.status='unknown';
          settleBudget(s,e.effectId,{},true);
          if (e.feeId && s.reservations[e.feeId]) settleBudget(s,e.feeId,{},true);
        }
        if (op) {
          op.closed=true;
          op.state=effects.length?'unknown':'cancelled';
          for(const j of op.jobs) if(j.status==='running') {
            j.status='cancelled';
            settleBudget(s,j.jobId,{},false);
            s.meter.used.parallel--;
          }
          s.activeOperationId=null;
        }
        if (!effects.length) { s.state='PAUSED'; s.pauseMode='drain'; s.pauseGateId??=uuid(); }
        commit('Reconciled',false);
      }
      return publicationOnly?{effects:[],exports:[]}:{effects,exports,epoch:s.epoch};
    });
    for (const e of pending.effects) {
      if (!e.createdOpId || !options.queryEffect) continue;
      const receipt=await Promise.resolve().then(()=>options.queryEffect(structuredClone(e))).catch(()=>null);
      if (receipt?.createdOpId!==e.createdOpId || !['succeeded','failed'].includes(receipt.status)) continue;
      await ledger.transaction(({s,commit})=>{
        guard(s.epoch===pending.epoch,'STALE_EPOCH');
        const row=s.externalEffects[e.effectId];
        if(row.status!=='unknown') return;
        settleBudget(s,e.effectId,receipt.usage??s.reservations[e.effectId].amount);
        row.status=receipt.status==='succeeded'?'settled':'failed';
        row.resultDigest=digest(receipt);
        // Release the unspent parent allocation once every child has a receipt.
        if (s.reservations[e.jobId]?.unknown && !Object.values(s.externalEffects).some(x=>
          x.jobId===e.jobId && ['intent','submitted','unknown'].includes(x.status)))
          settleBudget(s,e.jobId);
        if (!Object.values(s.externalEffects).some(x=>x.status==='unknown')) {
          s.state='PAUSED'; s.pauseMode??='drain'; s.pauseGateId??=uuid();
        }
        commit('EffectSettled');
      });
    }
    for(const op of pending.exports) enqueueExport(op.operationId);
    await exportTail;
    return ledger.state();
  }

  async function runOperation(operationId) {
    const state=await ledger.state();
    const concurrency=effectiveParallel(state.meter.limit,settings,options.availableSlots?.() ?? 8);
    const live=new Map();
    let failure;
    async function execute(job,slot) {
      const controller=new AbortController();
      running.set(job.jobId,controller);
      try {
        const perform=workspace=>executeOneStage(job,executors,{workspace,signal:controller.signal,imageSlot:slot,
          imagePolicy:async()=>imagePolicy(await ledger.state()),effect:(...args)=>effect(job,...args)});
        const result=options.withWorker ? await options.withWorker(projectDir,perform) : await perform();
        if (!controller.signal.aborted) await settle(job,result);
      } finally { running.delete(job.jobId); }
    }
    // A settlement may enqueue another stage or free a temporary budget
    // reservation. Refill every available lane before awaiting the next result.
    try {
      for (;;) {
        for (let slot=0;slot<concurrency && !failure;slot++) {
          if (live.has(slot)) continue;
          const job=await claim(operationId,undefined,{waitForSettlement:true});
          if (!job) break;
          live.set(slot,execute(job,slot).catch(error=>{failure??=error;}).then(()=>slot));
        }
        if (failure || !live.size) break;
        live.delete(await Promise.race(live.values()));
      }
    } finally { await Promise.all(live.values()); }
    if (failure) throw failure;
    return opView((await ledger.state()).operations[operationId]);
  }

  async function runDecisionTurn(runtime,context) {
    const turnId=context.turnId ?? uuid();
    const abort=new AbortController();
    const ctx={...context,turnId,signal:context.signal?AbortSignal.any([context.signal,abort.signal]):abort.signal};
    const check=s=>auth(ctx,s);
    const caps=await runtime.capabilities(ctx.signal);
    const wake=await ledger.claimWake(turnId,check,{resumeProbe:context.resumeProbe});
    if (!wake && context.wakeOnly) return null;
    ctx.scope=wake?.scope || 'production';
    const turnPreviews=createPreviewStore({now});
    ctx.previewStore=turnPreviews;
    const modelIds=[];
    let invoked=false,completed=false,usage={tokens:0,costMicros:0},last,started=false,repair,readOnly=true,accepted;
    const nativeTurn=()=>started && ctx.wakeOnly && caps.track==='cli' && !runtime.hostProxy &&
      !ctx.signal.aborted && wake?.scope==='production';
    const probeCandidate=()=>nativeTurn() && readOnly && wake.eventId && !wake.operationId && !wake.decisionId;
    const nativeInterrupted=code=>nativeTurn() && ['RUNTIME_INCOMPATIBLE','PROVIDER_UNAVAILABLE','TIMEOUT'].includes(code);
    function requireFeeApproval(s,commit,costMicros) {
      if (maySpend(s,costMicros)) return;
      if (!s.gates.some(g=>g.kind==='fee') && !terminal.includes(s.state) && !s.activeOperationId) {
        const g=gate(s,'fee','确认本次 API 对话的费用上限？');
        if (s.messages?.[wake?.eventId]) g.messageEventId=wake.eventId;
        commit('FeeApprovalRequired',true);
      }
      guard(false,'APPROVAL_REQUIRED');
    }
    async function reserveModel(s,commit) {
      const bound=options.modelUpperBound?.(s) ?? {tokens:0,costMicros:0};
      if (bound.costMicros) {
        guard(bound.costMicros<=await remainingCost(s),'BUDGET_EXHAUSTED');
        requireFeeApproval(s,commit,bound.costMicros);
      }
      const ref=uuid();
      reserveBudget(s,ref,{modelRequests:1,tokens:bound.tokens,costMicros:bound.costMicros});
      modelIds.push(ref);
      if (s.turns[turnId]) s.turns[turnId].reservations=[...modelIds];
    }
    try {
      const s=await ledger.transaction(async tx=>{
        const {s,commit}=tx;
        check(s);
        guard(!s.turns[turnId] && !s.wakeQueue.some(w=>w.status==='claimed' && w.turnId!==turnId),'BUSY');
        if (!wake) {
          guard(['IDLE','READY','DECISION'].includes(s.state),'INVALID_STATE');
          debit(s,{decisionTurns:1});
          activeTime(s,tx.tick(),turnId,true);
        }
        const hasTime=remainingQuota(s.meter,'activeMs')>0;
        // claimWake started the clock, but there is no model turn to settle.
        // Record the stop and its exact wake together, retaining the decision.
        if (!hasTime && wake?.scope==='production' && !s.pauseMode && !s.userGate && !s.activeOperationId &&
            ['IDLE','READY','DECISION'].includes(s.state)) {
          const claimed=s.wakeQueue.find(w=>w.wakeId===wake.wakeId && w.status==='claimed' && w.turnId===turnId);
          if (claimed) {
            const events=[];
            consumeWake(s,events,claimed,'BUDGET_EXHAUSTED');
            activeTime(s,tx.tick(),turnId,false);
            pause(s,'drain',events);
            s.pendingReasons=[...new Set([...s.pendingReasons,'BUDGET_EXHAUSTED'])];
            s.pauseBudgetIssue='task';
            commit('BudgetExhausted',true,{},events);
          }
        }
        guard(hasTime,'BUDGET_EXHAUSTED');
        if(!runtime.hostProxy) await reserveModel(s,commit);
        s.turns[turnId]={prepared:0,closed:false,reservations:[...modelIds],startedAt:new Date(now()).toISOString()};
        turns.set(turnId,abort);
        commit('ModelRequested');
        started=true;
        return s;
      });
      const view=createInputTurn(currentInputs,{taskId,role:'scheduler',epoch:s.epoch,inputVersion:s.inputVersion,turnId},
        {vision:caps.vision,rulerEnabled:settings.rulerEnabled!==false,autoInject:caps.vision?.input!=='preview' && ctx.autoInject!==false});
      media.set(turnId,view);
      // Native clients already received these exact images via their tested
      // preview channel. Don't send another copy or consume another image slot.
      if (caps.track==='cli') ctx.promptInputs=[...view.injected];
      const repairPreviews=[];
      if (caps.track==='cli' && autoAdvance && !s.forkScope && !ctx.allowedIds && !view.missingCritical() &&
          ctx.autoInject!==false && options.checkpointPreviews && repairDecision(s)) {
        // Native clients can save an MCP image to a private path outside the
        // turn. Supply verified renders through the existing preview allowlist.
        const scope={taskId,role:'scheduler',epoch:s.epoch,inputVersion:s.inputVersion,turnId};
        ctx.promptCheckpoints=new Map();
        for (const head of failedRepairHeads(s)) {
          if (!view.remaining().images) break;
          if (!['material','coloring','clay'].includes(head.stage)) continue;
          const previews=await options.checkpointPreviews(s,head,turnPreviews,scope);
          const start=view.blocks.length+1;
          if (previews?.length && view.attachEvidence(previews.map(p=>turnPreviews.resolve(scope,head.id,p)))) {
            const rows=previews.map(({sha256},i)=>({sha256,imageNumber:start+i}));
            ctx.promptCheckpoints.set(head.id,rows);
            repairPreviews.push({checkpointId:head.id,stage:head.stage,partId:head.partId,images:rows.map(r=>r.imageNumber)});
          }
        }
      }
      const allowed=allowedActions(s,ctx);
      const tools=buildProviderToolSchemas({flatStrings:ctx.flatStrings}).filter(t=>
        allowed.includes(t.name.slice(7)) &&
        (ctx.scope==='production' || reads.includes(t.name.slice(7))));
      const decision=s.pendingDecision && options.decisionPreviews?
        await options.decisionPreviews(s,s.pendingDecision,turnPreviews,{taskId,role:'scheduler',epoch:s.epoch,inputVersion:s.inputVersion,turnId}):s.pendingDecision;
      const budget=await effectiveMeter(s);
      const remainingBudget=Object.fromEntries(Object.keys(budget.used).filter(k=>k!=='attempts').map(k=>{
        const left=remainingQuota(budget,k);
        return [k,Number.isFinite(left)?Math.max(0,left):'unlimited'];
      }));
      const promptPlan=s.plan && {...s.plan};
      if (promptPlan) delete promptPlan.constraints;
      const modeling=masterModelingContext(s.settings,!!s.forkScope);
      if (budget.continuous) delete modeling.modelingSettings.maxIterations;
      const turn={role:'scheduler',taskId,turnId,epoch:s.epoch,tools,allowedActions:allowed,
        limits:{...budget.limit,maxToolCalls:budget.continuous?budget.limit.maxToolCalls:remainingBudget.toolCalls},
        deadlineAt:ctx.deadlineAt ?? new Date(Date.now()+300000).toISOString(),
        messages:[...(s.runtimeProfileId && s.epoch>0?[]:ctx.messages || []),{role:'user',content:[{type:'text',text:JSON.stringify({
          v:1,inputs:view.inputs,remaining:view.remaining(),revision:s.revision,decision,
          ...(repairPreviews.length && {repairPreviews}),
          ...(view.inputs.some(i=>i.role==='mask_ref') && {imageOrder:[...view.injected]}),
          message:s.messages?.[wake?.eventId] ?? null,scope:ctx.scope,planId:s.planId,taskState:s.state,
          ...modeling,
          ...(s.plan && revisionContext(s)),
          confirmEachStage,
          ...(autoAdvance && !s.forkScope && {productionMode:automatic?'automatic':'guided',localModelingOnly:!!s.settings.localModelingOnly,
            ...automaticInstructions(s,automatic)}),
          target:s.target,plan:promptPlan,skillIndex:skillIndex(catalog()),heads:Object.values(s.bindings).map(id=>s.heads[id]),
          budget,remainingBudget,gate:s.userGate,refinement:s.forkScope??null,observedDigest:s.observedDigest,
          intent:s.startApproved?'production':s.intent??policy.intent,history:s.historyRef?.reason??null,
          bom:s.forkScope?s.bom?.parts:undefined,authorizedStages:s.forkScope?.sequence,selection:s.selected,
          allowedActions:tools.map(t=>t.name),startApproved:s.startApproved??false})},...view.blocks]}]};
      // A pi response can contain several tool calls. Reserve at the actual
      // HTTP boundary, once per request, and settle even if the child exits.
      if(runtime.hostProxy) turn.reserveRequest=async ({images,tokens,costMicros})=>{
        const ref=uuid();
        const maxCostMicros=await ledger.transaction(async ({s,commit})=>{
          check(s);
          const limit=await modelUpperBound(s);
          ctx.signal.throwIfAborted();
          guard(tokens>0 && tokens<=limit.tokens && costMicros>=0 && costMicros<=limit.costMicros,'BUDGET_EXHAUSTED');
          requireFeeApproval(s,commit,costMicros);
          reserveBudget(s,ref,{tokens,costMicros});
          debit(s,{modelRequests:1,images});
          s.turns[turnId].reservations.push(ref);
          commit('ModelRequested');
          return costMicros;
        });
        return {maxCostMicros,settle:({usage:u,unknown})=>ledger.transaction(({s,commit})=>{
          check(s);
          const r=s.reservations[ref];
          guard(r && !r.unknown,'OUTCOME_UNKNOWN');
          const tokens=u?u.inputTokens+u.outputTokens:0,costMicros=u?.costMicros??0;
          const over=tokens>r.amount.tokens || costMicros>r.amount.costMicros;
          settleBudget(s,ref,{tokens:Math.min(tokens,r.amount.tokens),costMicros:Math.min(costMicros,r.amount.costMicros)},unknown||over);
          if(over) s.state='RECOVERING';
          commit(unknown||over?'OutcomeUnknown':'ModelSettled',over);
          guard(!over,'BUDGET_EXHAUSTED');
        })};
      };
      invoked=true;
      for await (const event of runtime.run(turn,ctx.signal)) {
        if (event.type==='usage' && !runtime.hostProxy) usage={tokens:event.inputTokens+event.outputTokens,costMicros:event.costMicros};
        if (event.type==='tool_call') {
          const blocks=[];
          const action=event.name.slice(7);
          if (!['status','inspect'].includes(action)) readOnly=false;
          const result=await handle({...ctx,blocks,toolName:event.name,action},event.args);
          if (result.ok && !result.replayed && !reads.includes(action)) {
            accepted=action==='advance'?{revision:result.revision,operationId:result.data.operation.operationId}:
              action==='plan' && autoAdvance?{revision:result.revision,planId:result.data.planId}:undefined;
          }
          const previous=repair;
          if (!reads.includes(action)) repair=undefined;
          if (autoAdvance && action==='revise' && result.ok && !result.replayed && result.revision===(previous?.revision??s.revision)+1 &&
              wake?.scope==='production' && wake.decisionId && wake.decisionId===s.pendingDecision?.decisionId &&
              allowed.includes('advance') && !ctx.allowedIds && !s.revisionOnly && s.plan && repairDecision(s)) {
            const {args:a}=normalizeAdapterEnvelope({projectId,taskId,action},event.args);
            const failed=failedRepairHeads(s);
            const draft=rejectedDraft(s);
            if (draft) failed.push(draft);
            const batch=a.stage==='whole_views'?[null]:a.partIds??s.plan.partIds;
            // After explicit resume, a revised sheet brief can cover missing
            // checkpoints. Never infer consent for other failed sheets.
            const sheets=trustedResume(s,wake,s.pendingDecision) ? decisionOperation(s)?.jobs.filter(failedPartSheet) : null;
            if (sheets?.length && a.stage==='part_views' && sheets.every(j=>batch.includes(j.partId))) failed.push(...sheets);
            const targets=[...(previous?.targets??[]),...batch];
            if (a.kind==='strategy' && (!previous || previous.stage===a.stage) &&
                (['whole_views','part_design','part_views'].includes(a.stage) ||
                a.stage==='material' && a.materialSettings || a.stage==='clay' && a.geometryEdits) &&
                new Set(targets).size===targets.length && batch.every(part=>failed.some(h=>
                  h.stage===a.stage && (h.partId??null)===part && s.strategies[stageKey(part,a.stage)]!==a.brief)))
              repair={revision:result.revision,stage:a.stage,targets,
                pending:failed.filter(h=>h.stage!==a.stage || !targets.includes(h.partId??null)).map(h=>h.id)};
          }
          if(!runtime.hostProxy) await ledger.transaction(async ({s,commit})=>{
            check(s);
            await reserveModel(s,commit);
            commit('ModelRequested');
          });
          await runtime.respond(turnId,event.callId,result,blocks);
        }
        if (event.type==='end' || event.type==='error') {
          last={...event}; completed=event.type==='end';
          if (completed && ctx.legacyAdapter && ctx.scope==='production') {
            const state=await ledger.state();
            const proposal=ctx.legacyAdapter(event.result?.text??'',state);
            if (proposal) {
              const answer=await handle(ctx,{v:1,projectId,taskId,...proposal,expectedRevision:state.revision,idempotencyKey:uuid()});
              guard(answer.ok,answer.error?.code);
            }
          }
        }
      }
      return last;
    } catch (error) {
      if (!(accepted && nativeInterrupted(error.code)) &&
          !(error.code==='RUNTIME_INCOMPATIBLE' && probeCandidate())) throw error;
      last={type:'error',code:error.code,retryable:false};
      return last;
    } finally {
      turnPreviews.revoke();
      turns.delete(turnId);
      media.get(turnId)?.revoke();
      media.delete(turnId);
      if (started) await ledger.transaction(tx=>{
        const {s,commit,tick}=tx;
        if (retired || s.epoch!==ctx.epoch || s.turns[turnId]?.ended) return;
        const events=[];
        for (const ref of modelIds) {
          const bound=s.reservations[ref].amount;
          // A local failure while preparing inputs has no external outcome.
          // Once the runtime is entered we retain any uncertain remainder.
          const actual={modelRequests:invoked?1:0,tokens:Math.min(usage.tokens,bound.tokens),costMicros:Math.min(usage.costMicros,bound.costMicros)};
          usage.tokens-=actual.tokens; usage.costMicros-=actual.costMicros;
          settleBudget(s,ref,actual,invoked && !completed);
        }
        s.turns[turnId].ended=true;
        activeTime(s,tick(),turnId,false);
        if (wake) consumeWake(s,events,s.wakeQueue.find(w=>w.wakeId===wake.wakeId));
        const overrun=usage.tokens>0 || usage.costMicros>0;
        if (overrun && !terminal.includes(s.state)) s.state='RECOVERING';
        // Only a normal reply that stopped after the repair needs a wake. A
        // same-turn advance, pause or intervening revision owns its own outcome.
        const repaired=repair && repair.revision===s.revision && last?.reason==='stop' && last.result?.disposition==='reply' &&
          !ctx.signal.aborted && !s.turns[turnId].closed && s.state==='READY' && ['final','whole_views','part_views'].includes(s.target) &&
          s.intent==='production' && !s.userGate && !s.pauseMode && !s.pendingDecision && !s.forkScope &&
          !s.inputApproval && s.inputDigest===s.observedDigest && !s.wakeQueue.some(w=>w.status!=='consumed') &&
          !Object.values(s.externalEffects).some(e=>['unknown','submitted','intent'].includes(e.status));
        const resume=repaired && !repair.pending.length;
        let followup;
        if (repaired && repair.pending.length) {
          // A turn may run out of edits after fixing only part of a batch.
          // Restore just the remaining bound failures for the next decision.
          // No new job may run until all blocked strategies are addressed.
          const heads=repair.pending.map(id=>s.heads[id]).filter(h=>h && h.partId && !h.passed &&
            s.audits[h.id]==='failed' && s.bindings[stageKey(h.partId,h.stage)]===h.id);
          if (heads.length===repair.pending.length) {
            const failed=heads.map(h=>h.partId);
            const stale=heads.some(h=>s.progress[stageKey(h.partId,h.stage)]?.blocked);
            followup=handoff(tx,{kind:'BATCH_EXCEPTION',heads,failed,succeeded:[],unstarted:[],reusable:[],
              comparisons:[],options:['revise','pause']},[stale?'NO_PROGRESS':'QUALITY_FAILED'],events);
          }
        }
        let blocked=false;
        if (resume) {
          // A replacement cannot be accepted without a separate audit.
          const {stage,targets}=repair;
          const exhausted=repairBlock(s,stage,targets);
          blocked=!!exhausted || remainingQuota(s.meter,'jobs')<2*targets.length;
          if (blocked) {
            pauseForRepair(s,events,exhausted,2*targets.length);
          }
        }
        // A failed native CLI handshake or transcript can occur after the first
        // read. Keep the original message for explicit probe-and-resume only.
        // Never replay a write, an operation, or a request with changed inputs.
        const held=last?.type==='error' && last.code==='RUNTIME_INCOMPATIBLE' && probeCandidate() &&
          s.messages?.[wake.eventId] && s.state==='IDLE' && !s.turns[turnId].closed &&
          !s.activeBomId && !s.plan && !s.activeOperationId && !s.userGate && !s.pendingDecision && !s.pauseMode &&
          !s.forkScope && !s.meter.reserved.costMicros && s.inputDigest===s.observedDigest &&
          !Object.keys(s.operations).length && !Object.keys(s.externalEffects).length &&
          !s.wakeQueue.some(w=>w.status!=='consumed');
        if (held) {
          s.generation++;
          last.awaitingProbe=true;
        }
        // A CLI may exit unsuccessfully *after* its tool was acknowledged.
        // The host already owns this exact revision. Drain its pending work
        // through the regular claim path without replaying the tool or prompt.
        if (accepted?.revision===s.revision && last?.type==='error' && nativeInterrupted(last.code) &&
            !s.pauseMode && s.inputDigest===s.observedDigest &&
            !Object.values(s.externalEffects).some(e=>['unknown','submitted','intent'].includes(e.status)) &&
            (accepted.operationId && accepted.operationId===s.activeOperationId && s.state==='RUNNING' &&
              s.turns[turnId].closed && !s.operations[accepted.operationId]?.closed ||
             accepted.planId && accepted.planId===s.planId && s.pendingDecision?.kind==='BOM_READY' &&
              ['DECISION','WAITING_USER'].includes(s.state))) {
          last.committed=true;
          events.push({type:'CliInterruptedAfterCommit',code:last.code,turnId,...accepted});
        }
        // A scheduler can finish with only a text diagnosis. Keep the failed
        // decision and a usable Resume action instead of an idle progress bar.
        const stranded=ctx.wakeOnly && wake?.decisionId===s.pendingDecision?.decisionId &&
          !ctx.signal.aborted && unattendedDecision(s);
        if (stranded) pause(s,'drain',events);
        const next=held?{eventId:wake.eventId,requiresProbe:true}:resume && !blocked?{eventId:s.planId}:followup;
        commit('TurnSettled',overrun || blocked || !!stranded || !!followup,next?{wake:next}:{},events);
        guard(!overrun,'BUDGET_EXHAUSTED');
      });
      else if (wake) await ledger.consumeWake(wake.wakeId,turnId);
    }
  }
  function trustedResume(s,w,d) {
    return !!w?.eventId && Object.values(s.userApprovalRefs).some(a=>a.eventId===w.eventId && a.scope==='resume' &&
      a.option==='resume' && a.proof===d.evidenceDigest);
  }
  // Older CLIs could see UV bleed in the transparent margin of an aligned
  // front. Allow a user resume to reinspect that same front once, only for
  // a host-selected repair. beforeClaim revalidates the original audit and
  // rebuilds the same locks. A new rejection cannot take this path again.
  function recheckAlignedFront(s,job,w) {
    const key='root:whole_views',id=s.bindings[key],quality=s.details[id]?.quality;
    if (s.track!=='cli' || !options.beforeClaim || !trustedResume(s,w,s.pendingDecision) ||
        !repairDecision(s) || s.forkScope || s.stageEdits?.[key] || job.auditRedraw || !job.viewEdit ||
        job.viewEdit.redrawViews.includes('front') || draftFailure(s,job)?.view!=='front' ||
        !id || job.reuseViews?.id!==id || job.reuseViews.digest!==s.heads[id]?.digest ||
        s.audits[id]!=='failed' || !validDigest(s.auditRefs?.[id]) || !quality?.hardVeto ||
        !quality.repairViews?.length || quality.repairViews.includes('front') ||
        repairBlock(s,job.stage,[job.partId])) return false;
    const effects=Object.values(s.externalEffects);
    const own=effects.filter(e=>e.jobId===job.jobId);
    return own.length===1 && own[0].step==='review-1' && !own[0].feeId &&
      !effects.some(e=>['unknown','submitted','intent'].includes(e.status));
  }
  // Only a trusted resume tied to this exact decision may restart a stalled
  // projection, a known unsent image job or a settled inspection timeout.
  function resumeImageJob(s,w,d) {
    if (d.kind!=='BATCH_EXCEPTION' || d.requiresUser || !w.eventId || !options.checkDispatch) return false;
    if (!trustedResume(s,w,d)) return false;
    const draft=rejectedDraft(s);
    if (draft?.viewEdit) return recheckAlignedFront(s,draft,w);
    if (d.evidence.draftStall) return options.beforeClaim && repairDecision(s) && rejectedDraft(s) &&
      !Object.values(s.externalEffects).some(e=>['unknown','submitted','intent'].includes(e.status));
    if (d.reasons?.length!==1) return false;
    const op=decisionOperation(s);
    if (options.beforeClaim && op?.closed && ['AUDIT_MISSING','TIMEOUT'].includes(d.reasons[0])) {
      const failed=op.jobs.filter(j=>j.status==='failed');
      return failed.length>0 && failed.every(j=>missingMirrorReview(s,j)) &&
        !Object.values(s.externalEffects).some(e=>['unknown','submitted','intent'].includes(e.status));
    }
    if (d.reasons[0]==='PROVIDER_UNAVAILABLE' && (reviewBatch(s,op) || options.beforeClaim &&
        (partialCliViews(s,op) || options.workerTrack==='cli' && refusedCliImages(s,op,{explicit:true})))) return true;
    if (!op?.closed || op.jobs.length!==1) return false;
    const [job]=op.jobs;
    if (job.kind!=='produce' || job.status!=='failed' || job.errorCode!==d.reasons[0]) return false;
    const effects=Object.values(s.externalEffects).filter(e=>e.jobId===job.jobId);
    if (job.errorCode==='BUDGET_EXHAUSTED' && job.budgetIssue==='image' && s.meter.imageApi)
      return effects.every(e=>['settled','failed','not_sent'].includes(e.status));
    if (job.errorCode==='BUDGET_EXHAUSTED' && job.budgetIssue==='stage' && !op.claimed && !effects.length) {
      const info=stageBudget(s);
      return info && info.used<info.limit && ['whole_views','part_design','part_views'].includes(job.stage);
    }
    if (job.errorCode==='APPROVAL_REQUIRED')
      return ['whole_views','part_design','part_views'].includes(job.stage) && !effects.length;
    return false;
  }
  // An explicitly delegated production run only needs the model for planning and repairs.
  // Handle routine handoffs through the normal revision, audit and publication checks.
  async function continueProduction(s) {
    if (!autoAdvance || !s.plan || !s.activeBomId || s.forkScope || s.userGate || s.pauseMode ||
        s.revisionOnly || s.inputApproval || s.inputDigest!==s.observedDigest || s.target==='bom' ||
        !['READY','DECISION'].includes(s.state) || s.intent!=='production' ||
        s.wakeQueue.some(w=>w.status==='claimed' || w.status==='pending' && s.messages?.[w.eventId])) return false;
    const d=s.pendingDecision;
    // A UI pause may arrive before the scheduler claims the failure. In
    // that case both wakes exist. Only the explicit resume carries proof
    // for this retry. Dismissing the decision consumes both atomically.
    const resume=d && s.wakeQueue.findLast(w=>w.status==='pending' && w.scope==='production' &&
      w.decisionId===d.decisionId && resumeImageJob(s,w,d));
    const w=resume??s.wakeQueue.find(w=>w.status==='pending' && w.scope==='production' &&
      (w.decisionId ? w.decisionId===d?.decisionId : !!w.operationId || !!w.eventId));
    if (!w) return false;
    // beforeClaim verifies any draft. The assembled set must still pass
    // local geometry checks and independent review.
    const draft=rejectedDraft(s);
    // Only a host-selected replacement may retry its own rejected face.
    // beforeClaim rebuilds the locks from the pinned checkpoint and audit.
    const retryFace=draft?.auditRedraw && !s.stageEdits?.['root:whole_views'] &&
      draft.reuseViews?.id===s.bindings['root:whole_views'] &&
      (draft.viewEdit?.redrawViews.includes(draftFailure(s,draft).view) || measuredRepair(s,draft));
    const repair=d && (w.operationId || trustedResume(s,w,d)) && options.beforeClaim && options.checkDispatch &&
      repairDecision(s) && !blockingGroups(s).length && d.reasons.length===1 && d.reasons[0]==='QUALITY_FAILED' &&
      (draft?!draft.viewEdit || retryFace:targetedViewRepair(s)) &&
      !Object.values(s.externalEffects).some(e=>['unknown','submitted','intent'].includes(e.status));
    const prior=d && w.operationId && decisionOperation(s);
    const retry=prior && prior.operationId===w.operationId && options.beforeClaim && options.checkDispatch && !d.requiresUser &&
      d.reasons.length===1 && d.reasons[0]==='PROVIDER_UNAVAILABLE' &&
      (!prior.reviewRetry && reviewBatch(s,prior) ||
       options.workerTrack==='cli' && !prior.imageRetry && retryableCliImages(s,prior));
    if (d && !['BOM_READY','WHOLE_VIEWS_READY','STAGE_READY','DELIVERY_READY'].includes(d.kind) &&
        !repair && !retry && !resume) return false;
    // A limited image request ends at the requested stage. Never spin on an empty operation.
    if (!d && ['part_design','part_views'].includes(s.target) &&
        s.plan.partIds.every(id=>boundHead(s,id,s.target)?.passed)) return false;
    const publish=d?.evidence.phase==='publish';
    const action=publish?'verify':'advance';
    if (d && !d.allowed.includes(action)) return false;
    const args=publish ? {scope:'delivery',checkpointId:d.evidence.candidate.id,evidenceDigest:d.evidenceDigest}
      : {planId:s.planId,until:'next_milestone',maxJobs:s.meter.limit.maxJobs,...(d && {decisionId:d.decisionId})};
    const response=await handle({role:'scheduler',projectId,taskId,turnId:uuid(),epoch:s.epoch,[hostWake]:w.wakeId,
      allowedActions:[action]},{v:1,action,projectId,taskId,args,expectedRevision:s.revision,idempotencyKey:uuid()});
    if (!response.ok || (publish && !response.data.passed)) {
      const reason=response.error?.code || 'QUALITY_FAILED';
      if (['STALE_DECISION','REVISION_CONFLICT','STALE_EPOCH'].includes(reason)) return false;
      return ledger.transaction(({s:live,commit})=>{
        if (reason==='APPROVAL_REQUIRED' && live.userGate?.kind==='fee') return true;
        if (reason==='BUDGET_EXHAUSTED' && live.state==='PAUSED' && ['image','task'].includes(live.pauseBudgetIssue)) return true;
        // A rejected call can omit the revision (including a tool budget rejection).
        // Never reschedule the same failed wake without persisting a state change.
        if (live.revision!==(response.revision??s.revision) || live.epoch!==s.epoch ||
            live.userGate || !['READY','DECISION'].includes(live.state)) return false;
        const events=[];
        pause(live,'drain',events);
        live.pendingReasons=[reason];
        const pending=live.wakeQueue.find(x=>x.wakeId===w.wakeId);
        if (pending?.status==='pending') consumeWake(live,events,pending,reason);
        commit('Paused',true,{},events);
        return true;
      });
    }
    return true;
  }
  let consumer,requested=false;
  function wake(runtime,context={}) {
    requested=true;
    if (consumer) return consumer;
    consumer=(async()=>{
      let count=0;
      let finalState;
      do {
        if (retired) return ledger.state();
        requested=false;
        const s=finalState=await ledger.state();
        if (s.activeOperationId && s.state==='RUNNING') {
          await runOperation(s.activeOperationId);
          requested=true;
          continue;
        }
        if (!s.wakeQueue.some(w=>w.status==='pending') || !runtime) continue;
        if (await continueProduction(s)) { requested=true; continue; }
        if (count>=(context.maxTurns??Infinity)) continue;
        const end=await runDecisionTurn(runtime,{...context,role:'scheduler',taskId,projectId,epoch:s.epoch,
          wakeOnly:true,turnId:uuid()});
        if (end) {
          count++;
          requested=true;
          // The durable gate is the result of this turn. The trusted decision
          // will wake the original message with a new generation.
          if (end.type==='error' && end.code==='APPROVAL_REQUIRED' &&
            (await ledger.state()).userGate?.kind==='fee') continue;
          context.onTurn?.(end);
          if (end.awaitingProbe) return ledger.state();
        }
      } while (requested);
      return finalState;
    })().finally(()=>{consumer=null;});
    return consumer;
  }
  async function preview(blobId) { return previews.readForUi(uiScope(await ledger.state()),blobId); }
  return {handle,recover,enableContinuous,switchRuntime,retire,changeColoring,deliverTrustedEvent,runDecisionTurn,runOperation,ledger,wake,preview,effectiveMeter,
    hasActiveTasks:()=>Boolean(consumer || turns.size || running.size || exportsPending.size),
    claimJob:claim,settleJob:settle,claimWake:ledger.claimWake,consumeWake:ledger.consumeWake,
    waitForExports:()=>exportTail};
}
