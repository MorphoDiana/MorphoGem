// The host owns the policy. CLI processes share a frozen copy for this run;
// the publication and part barriers independently use the in-memory settings.
import fs from 'node:fs/promises';
import path from 'node:path';
import {createHash, randomUUID as cryptoRandomUuid} from 'node:crypto';
import {isDeepStrictEqual} from 'node:util';
import {guard,digest} from './master-schema.mjs';
import {atomicWrite,atomicWriteUnlocked,withFileWriteLock} from '../server/server-blender.mjs';
import {checkFBX} from '../public/mgem-project.mjs';
import {modelSettings} from '../public/agent-model-settings.mjs';
import {artifactStages,isRolledBackCheckpoint,listReceipts,MAX_LINEAGE_NODES,MAX_TOTAL_LINEAGE_NODES,modelStages,partKey,readManifest,readReceipt,readRolledBackSet,safeCreatedAt,uuid,verifyAssemblyMirrorConsistency} from './agent-route.mjs';
import {artifactCheckpoint,validateArtifactMetadata} from './agent-artifacts.mjs';
import {stageRubric} from './agent-critic.mjs';

export async function savePolicy(folder,run,settings) {
  await atomicWrite(path.join(folder,`quality-${run}.json`),JSON.stringify(settings));
}

export async function readPolicy(folder,run) {
  if (!uuid.test(run)) return null;
  try {
    const folderSt = await fs.lstat(folder);
    if (folderSt.isSymbolicLink() || !folderSt.isDirectory()) {
      if (process.env.MORPHOGEM_QUALITY_RUN !== run) return null;
      throw Error('Invalid quality policy folder');
    }
    const policyPath = path.join(folder, `quality-${run}.json`);
    const st = await fs.lstat(policyPath);
    if (st.isSymbolicLink() || !st.isFile()) {
      if (process.env.MORPHOGEM_QUALITY_RUN !== run) return null;
      throw Error('Invalid quality policy file');
    }
    return modelSettings(await readManifest(folder,`quality-${run}.json`));
  } catch (e) {
    // Standalone, pre-policy CLI workspaces have no host run.
    if (e.code === 'ENOENT' && process.env.MORPHOGEM_QUALITY_RUN !== run) return null;
    throw e;
  }
}

export function qualityPrompt(settings) {
  if (settings.deliveryMode==='assembled_clay') return `Require clay >= ${settings.clayThreshold}/100 for every part. Use metric rulers and orthographic views. Reject missing scores, major defects, copied hulls and flat extrusions. The host enforces the script and blind review scores, rubric floors, and a maximum of ${settings.maxIterations} attempts per part and stage. Stop after each new mesh checkpoint for independent review. Repair only affected geometry. Never alter evidence or advance failed work. Assemble approved parts and verify the final clay model.`;
  const targets = modelStages.map(s=>`${s} >= ${settings[s+'Threshold']}`).join(', ');
  return `MANDATORY quality gates: ${targets} (dual-track scoring uses 70% script + 30% blind critic for all three stages, including Protocol V3 coloring. Blind scores below min(70, target) fail. The host coloring command includes geometric registration and depth-based protection against projection through occluders. Flat extruded slabs, copied visual-hull shells, major defects, or stage rubric floors <7/<7/<6 are vetoed; painted 2D lines belong to coloring, not clay grooves). Maximum ${settings.maxIterations} builds INCLUDING the first, per stage per component in this run. Create comparable orthographic references before clay (default front + canonical left/right + top + iso; omit 2D bottom unless underside-specific design is explicitly required) and follow the metric rulers/cross-section envelope in view-gates/<viewId>/rulers.json (bottom-center local origin: X in [-W/2,W/2], Y in [-D/2,D/2], Z in [0,H], front -Y). Missing scores fail. After one mesh checkpoint stop for host comparison and a fresh blind visual audit. On a repair turn stay at that stage, use the selected best script and independent review to fix the largest real discrepancy. Do not perform your own rollback. Never alter receipts, scores, policy or references to pass. Never advance, assemble or deliver a failed version. At the limit stop and report the best checkpoint, scores and remaining defects.`;
}

export function parseJsonWithBom(rawTextOrBuffer) {
  const str = Buffer.isBuffer(rawTextOrBuffer)
    ? rawTextOrBuffer.toString('utf8')
    : String(rawTextOrBuffer ?? '');
  return JSON.parse(str.replace(/^\uFEFF/, ''));
}

export function parseAuditSnapshotRecord(id, snap) {
  if (!snap || !snap.exists) return null;
  if (!Buffer.isBuffer(snap.bytes) || snap.bytes.length > 1024 * 1024) {
    return {id, corruptAudit: true};
  }
  if (snap.stat && Number.isInteger(snap.stat.nlink) && snap.stat.nlink > 1) {
    return {id, corruptAudit: true};
  }
  try {
    const aud = parseJsonWithBom(snap.bytes);
    return aud && typeof aud === 'object' && !Array.isArray(aud) && aud.id === id
      ? aud
      : {id, corruptAudit: true};
  } catch {
    return {id, corruptAudit: true};
  }
}

export async function readAuditRecord(dir, id) {
  if (!dir || typeof id !== 'string' || !uuid.test(id)) return null;
  const file = path.join(dir, `audit-${id}.json`);
  try {
    await fs.lstat(file);
  } catch (e) {
    if (e.code === 'ENOENT') return null;
    return {id, corruptAudit: true};
  }
  try {
    const aud = await readManifest(dir, `audit-${id}.json`);
    if (aud?.snapshotDigest || aud?.reviewProtocol) await verifySnapshot(dir,aud);
    if (aud?.snapshotDigest) {
      const receipt=await readReceipt(dir,id);
      if (digest(receipt)!==aud.checkpointDigest || receipt.stage!==aud.stage) return {id,corruptAudit:true};
    }
    return aud?.id === id ? aud : {id, corruptAudit: true};
  } catch {
    return {id, corruptAudit: true};
  }
}

// D22. The host pins the immutable snapshot digest in the task ledger. An older
// audit without these bindings remains readable for historical exports only.
export function requiredAudits(asset) {
  if (asset.stage==='bom') return [];
  if (['whole_views','part_design','part_views','lowpoly'].includes(asset.stage)) return ['audit'];
  guard(stageRubric(asset.stage),'ROUTE_INVALID');
  return asset.needsReview || asset.review?.needsReview ? ['blind_audit','audit'] : ['blind_audit'];
}
export const auditBinding=(receipt,policyDigest,gateDigest=null)=>({
  id:receipt.id,stage:receipt.stage,checkpointDigest:digest(receipt),policyDigest,gateDigest,
  qualityProtocol:receipt.qualityProtocol??2,reviewProtocol:1,
});
export const viewAuditIssues=Object.freeze([
  'identity','scale','orientation','silhouette','color','occlusion','alignment','missing_views','handedness',
]);
const issueCodes=issues=>Array.isArray(issues)?[...new Set(issues.filter(code=>viewAuditIssues.includes(code)))]:[];
const boxMarkers=text=>typeof text==='string'?text.match(/\[\s*box/gi)?.length??0:0;
function validViewBox(box) {
  return Array.isArray(box) && box.length===4 && box.every(v=>Number.isFinite(v) && v>=0 && v<=1) &&
    box[0]<box[2] && box[1]<box[3] && (box[0]>0 || box[1]>0 || box[2]<1 || box[3]<1);
}
// Keep free-form observations out of scheduler instructions. Only a pinned
// review for this exact image set may supply bounded data to a repair.
export function viewRepairs(defects,roles,defaultRole) {
  if (!Array.isArray(defects)) return [];
  const clean=s=>typeof s==='string'?Array.from(s.replace(/[\u0000-\u001f]+/gu,' ').trim()).slice(0,480).join(''):'';
  return defects.flatMap(d=>{
    if (!d) return [];
    const issue=clean(d.issue),fix=clean(d.fix);
    const role=defaultRole??d.role??issue.match(/^\[?(front|left|right|top|back|bottom)\b/i)?.[1]?.toLowerCase();
    // Count tags before truncating the stored text so a late or duplicate
    // marker cannot silently lose its scope.
    const markers=boxMarkers(d.issue),inFix=boxMarkers(d.fix);
    const marked=markers || inFix || Object.hasOwn(d,'box');
    if (!roles.includes(role) || !issue || !fix || !viewAuditIssues.includes(d.area)) {
      guard(!marked,'AUDIT_INVALID');
      return [];
    }
    const repair={role,area:d.area,issue,fix};
    // The reviewer has only four defect fields. Persist the normalized XYXY
    // rectangle alongside its original tag and verify both on replay. Never
    // turn a malformed local correction into an unrestricted view edit.
    if (marked) {
      const tag=issue.match(/^\[([a-z]+)\]\s*\[box\s+([^\]]+)\]/i);
      guard(tag && tag[1].toLowerCase()===role && markers===1 && !inFix &&
        !/\[camera\]/i.test(d.issue+' '+d.fix),'AUDIT_INVALID');
      const coords=tag[2].split(',').map(n=>n.trim());
      guard(coords.every(n=>/^(?:\d+(?:\.\d+)?|\.\d+)$/.test(n)),'AUDIT_INVALID');
      const box=coords.map(Number);
      guard(validViewBox(box) && (!Object.hasOwn(d,'box') || isDeepStrictEqual(d.box,box)),'AUDIT_INVALID');
      repair.box=box;
    }
    return [repair];
  }).slice(0,16);
}

// Only explicit, fully scoped minor observations can move to a mesh review.
// A bare refusal, a camera reset or a missing projection still blocks the set.
export function assessViewReview(verdict,roles) {
  const {defects,recommendation}=verdict;
  guard(['accept','review','repair'].includes(recommendation) && Array.isArray(defects) &&
    defects.every(d=>['minor','major'].includes(d?.severity)),'AUDIT_INVALID');
  const rows=viewRepairs(defects,roles);
  const blocked=d=>d.severity==='major' || ['missing_views','handedness'].includes(d.area) ||
    /\[camera\]/i.test(d.issue+' '+d.fix);
  const blockers=defects.filter(blocked);
  if (blockers.length) return {passed:false,defects:blockers};
  if (!defects.length) return {passed:recommendation==='accept',defects};
  guard(rows.length===defects.length,'AUDIT_INVALID');
  return {passed:true,defects};
}

// A rejected plan cannot establish that an object in elevation is attached
// to the near edge. Repair the camera first, then review the full set again.
// This only narrows a veto's next repair. Never weaken the veto itself or
// change the original signed evidence, even when reading an older checkpoint.
function wholeRepairOrder(repairs) {
  const rejectedPlans=['top','bottom'].filter(role=>repairs.some(d=>d.role===role &&
    d.area==='orientation' && /\[camera\]/i.test(d.issue)));
  if (!rejectedPlans.length) return repairs;
  return repairs.filter(({role,area,issue,box})=>{
    if (!['front','back','left','right'].includes(role) || !['alignment','occlusion'].includes(area) ||
        /\[camera\]|\[independent-mount\]/i.test(issue)) return true;
    const anchor=issue.match(/\[depends (top|bottom)\]/i)?.[1]?.toLowerCase();
    if (anchor) return !rejectedPlans.includes(anchor) ||
      !/\[problem (?:extra|duplicate|additional|missing)-[a-z0-9-]+\]/i.test(issue);
    // Earlier reviewers cited a plan in the observed issue and proposed
    // removing a support in the fix. A proposed removal is not evidence of
    // a separate support. Leave untagged, unlocalized or proven errors alone.
    if (!box || !/\[problem (?:extra|duplicate|additional)-[a-z0-9-]+\]/i.test(issue) ||
        /\b(?:mounts?|bases?|pedestals?|footings?|sockets?|pivots?|supports?|turntables?)\b|底座|基座|支座|转盘|安装点/i.test(issue)) return true;
    return !rejectedPlans.some(plan=>plan==='top'?
      /\b(?:top (?:view|projection)|overhead plan)\b|俯视图|顶视图/i.test(issue):
      /\b(?:bottom (?:view|projection)|underside plan)\b|仰视图|底视图/i.test(issue));
  });
}

// Store only scoped, bounded observations. The reviewer's prose must never
// become part of the blind critic's instructions.
function deferredViews(repairs) {
  const unique=new Map();
  for (const {role,area,box} of repairs) {
    const check={role,area,...(box && {box})};
    unique.set(digest(check),check);
  }
  return [...unique.values()];
}
const auditHash=bytes=>createHash('sha256').update(bytes).digest('hex');
async function immutable(dir,name,bytes) {
  const file=path.join(dir,name);
  try { await fs.writeFile(file,bytes,{flag:'wx',mode:0o600}); }
  catch(e) {
    if (e.code!=='EEXIST') throw e;
    guard((await fs.lstat(file)).isFile() && bytes.equals(await fs.readFile(file)),'AUDIT_INVALID');
  }
}
async function verifySnapshot(dir,record) {
  const {snapshotDigest,...snapshot}=record;
  guard(digest(snapshot)===snapshotDigest && snapshot.reviewProtocol===1,'AUDIT_INVALID');
  const saved=await readManifest(dir,'review-'+snapshotDigest+'.json');
  guard(digest(saved)===snapshotDigest,'AUDIT_INVALID');
  for (const hash of Object.values(snapshot.boards)) {
    guard(/^[a-f0-9]{64}$/.test(hash),'AUDIT_INVALID');
    const file=path.join(dir,'review-'+hash+'.png'),stat=await fs.lstat(file);
    guard(stat.isFile() && stat.nlink===1 && auditHash(await fs.readFile(file))===hash,'AUDIT_INVALID');
  }
}
// Share validated numeric evidence only. Free-form blind review notes are not
// instructions and must not be forwarded into the next production prompt.
function repairScores(base, verdict) {
  if (!base || base.passed || base.corruptAudit || !verdict) return {};
  const {target,scriptScore}=base;
  const {agentScore,rubric}=verdict;
  return {scores:{target,scriptScore,agentScore,rubric}};
}

export async function stageAuditStatus(dir,receipt,settings,policyDigest,gateDigest=null,pinned=null) {
  const kinds=requiredAudits(receipt);
  if (!kinds.length) return {passed:true};
  const record=await readAuditRecord(dir,receipt.id);
  const missing={passed:false,missingAudit:true,auditKind:kinds[0]};
  guard(!record?.corruptAudit && (!pinned || pinned===record?.snapshotDigest),'AUDIT_INVALID');
  const base=modelStages.includes(receipt.stage) && evaluateQuality(receipt,record,settings);
  if (receipt.hardVeto || receipt.quality?.hardVeto || record?.hardVeto || base?.hardVeto ||
      record?.majorDefectVeto || record?.rubricVeto || record?.blindProofFailed) {
    const veto={passed:false,hardVeto:true,score:base?.effectiveScore??null};
    // A local geometry floor can stop production before any blind review.
    // Keep it distinct from a missing or invalid review of an audited mesh.
    if (!record && base?.claySubscoreVeto && !base.corruptAudit) return {...veto,localClayVeto:true};
    // A legacy or mismatched veto still blocks the asset. Only the current,
    // verified review may supply repair hints to a subsequent job.
    if (record?.snapshotDigest && record.schemaVersion===2 && record.hardVeto===true &&
        Object.entries(auditBinding(receipt,policyDigest,gateDigest)).every(([k,v])=>record[k]===v) &&
        kinds.every(k=>record.boards?.[k] && record.reviewers?.[k]?.model && record.reviewers[k].track)) {
      if (kinds.length===1 && kinds[0]==='blind_audit') {
        const verdict=validateBlindRubricStructure(receipt.stage,record,record.qualityProtocol);
        const {scores}=repairScores(base,verdict);
        if (scores) return {...veto,scores,auditRef:record.snapshotDigest};
      }
      if (!kinds.includes('audit') || record.reviewPassed!==false) return veto;
      const reported=issueCodes(record.reviewIssues);
      const rows=viewRepairs(record.viewRepairs,Object.keys(receipt.images??{})).filter(d=>reported.includes(d.area));
      const repairs=receipt.stage==='whole_views'?wholeRepairOrder(rows):rows;
      const issues=reported.filter(area=>!rows.some(d=>d.area===area) || repairs.some(d=>d.area===area));
      if (issues.length) return {...veto,issues,auditRef:record.snapshotDigest,...(repairs.length && {repairs})};
    }
    return veto;
  }
  if (!record?.snapshotDigest) return missing;
  const binding=auditBinding(receipt,policyDigest,gateDigest);
  guard(record.stage===binding.stage && record.checkpointDigest===binding.checkpointDigest &&
    record.qualityProtocol===binding.qualityProtocol,'AUDIT_INVALID');
  if (record.policyDigest!==policyDigest || record.gateDigest!==gateDigest) return missing;
  for (const kind of kinds) {
    if (!record.boards[kind]) return {...missing,auditKind:kind};
    guard(record.reviewers[kind]?.model && record.reviewers[kind]?.track,'AUDIT_INVALID');
  }
  if (kinds.includes('audit')) guard(record.reviewPassed===true,'AUDIT_INVALID');
  if (!kinds.includes('blind_audit')) return {passed:true,auditRef:record.snapshotDigest,
    ...(record.deferredViews?.length && {deferredViews:record.deferredViews})};
  const rubric=validateBlindRubricStructure(receipt.stage,record,binding.qualityProtocol);
  guard(rubric && !base?.corruptAudit,'AUDIT_INVALID');
  const hardVeto=rubric.rubricVeto || rubric.majorDefectVeto || rubric.shapeVeto;
  const score=base ? base.effectiveScore : rubric.agentScore;
  return {passed:!hardVeto && (base ? base.passed : score>=80),score,hardVeto,auditRef:record.snapshotDigest,
    ...(record.viewReview && {viewReview:record.viewReview}),
    ...repairScores(base,rubric)};
}

export async function writeStageAudit(dir,receipt,settings,{policyDigest,gateDigest=null,reviews,assertCurrent}) {
  const binding=auditBinding(receipt,policyDigest,gateDigest);
  const name='audit-'+receipt.id+'.json';
  return withFileWriteLock(path.join(dir,name),async()=>{
    const prior=await stageAuditStatus(dir,receipt,settings,policyDigest,gateDigest);
    guard(prior.missingAudit && !prior.hardVeto,'AUDIT_INVALID');
    const repairs=['whole_views','part_views'].includes(receipt.stage)?
      viewRepairs(reviews.audit?.defects,Object.keys(receipt.images??{})):[];
    const snapshot={...binding,schemaVersion:2,boards:{},reviewers:{},hardVeto:false};
    for (const kind of requiredAudits(receipt)) {
      const review=reviews[kind];
      guard(review?.model && review.track && review.board?.length,'AUDIT_MISSING');
      const hash=auditHash(review.board);
      await immutable(dir,'review-'+hash+'.png',Buffer.from(review.board));
      snapshot.boards[kind]=hash;
      snapshot.reviewers[kind]={track:review.track,model:review.model};
      if (kind==='audit') {
        guard(typeof review.passed==='boolean','AUDIT_INVALID');
        snapshot.reviewPassed=review.passed;
        snapshot.hardVeto ||= !review.passed;
        if (review.passed && repairs.length) {
          guard(review.defects.every(d=>d.severity==='minor') && repairs.length===review.defects.length &&
            assessViewReview({defects:review.defects,recommendation:'accept'},Object.keys(receipt.images)).passed,'AUDIT_INVALID');
          snapshot.deferredViews=deferredViews(repairs);
        }
        const issues=review.passed?[]:issueCodes(review.issues);
        if (issues.length) snapshot.reviewIssues=issues;
        const matched=repairs.filter(d=>issues.includes(d.area));
        if (matched.length) snapshot.viewRepairs=matched;
      } else {
        const v=review.verdict;
        guard(v?.ok && v.proofVerified,'AUDIT_INVALID');
        if (review.viewChecks?.length) {
          guard(Array.isArray(v.viewResults) && v.viewResults.length===review.viewChecks.length &&
            v.viewResults.every(x=>['clear','minor','major'].includes(x)) &&
            (!v.viewResults.includes('major') || v.majorDefectVeto),'AUDIT_INVALID');
          snapshot.viewReview={sources:digest(review.viewChecks),results:v.viewResults};
        }
        Object.assign(snapshot,{proofVerified:true,rubric:v.rubric,agentScore:v.agentScore,blindDefects:v.defects,
          rubricVeto:v.rubricVeto,majorDefectVeto:v.majorDefectVeto,shapeVeto:v.shapeVeto});
        guard(validateBlindRubricStructure(receipt.stage,snapshot,binding.qualityProtocol),'AUDIT_INVALID');
        snapshot.hardVeto ||= !!(v.rubricVeto || v.majorDefectVeto || v.shapeVeto);
      }
    }
    const snapshotDigest=digest(snapshot);
    await immutable(dir,'review-'+snapshotDigest+'.json',Buffer.from(JSON.stringify(snapshot)));
    guard(digest(await readReceipt(dir,receipt.id))===binding.checkpointDigest,'ARTIFACT_CORRUPT');
    assertCurrent?.();
    await atomicWriteUnlocked(path.join(dir,name),JSON.stringify({...snapshot,snapshotDigest}));
    return stageAuditStatus(dir,receipt,settings,policyDigest,gateDigest,snapshotDigest);
  });
}

function validateBlindRubricStructure(stage, audit, protocol = 2) {
  const spec = stageRubric(stage, protocol);
  if (!spec || !audit || audit.proofVerified !== true) return null;
  if (!Number.isFinite(audit.agentScore) || audit.agentScore < 10 || audit.agentScore > 100) return null;
  if (!audit.rubric || typeof audit.rubric !== 'object' || Array.isArray(audit.rubric)) return null;
  if (audit.blindDefects !== undefined && !Array.isArray(audit.blindDefects)) return null;
  const rubric = {};
  for (const key of spec.keys) {
    const val = audit.rubric[key];
    if (!Number.isInteger(val) || val < 1 || val > 10) return null;
    rubric[key] = val;
  }
  const weighted = 10 * spec.keys.reduce((acc, k, idx) => acc + spec.weights[idx] * rubric[k], 0);
  const weakest = Math.min(...spec.keys.map(k => rubric[k]));
  const expectedScore = Math.round(Math.min(weighted, 10 * (weakest + 1), 100) * 10) / 10;
  if (Math.abs(audit.agentScore - expectedScore) > 0.11) return null;
  const failedFloors = spec.keys.filter(k => rubric[k] < spec.floors[k]);
  const derivedRubricVeto = failedFloors.length > 0;
  const derivedShapeVeto = stage === 'clay' && (rubric.shape < 7 || rubric.volume < 7);
  let derivedMajorDefectVeto = false;
  if (Array.isArray(audit.blindDefects)) {
    for (const d of audit.blindDefects) {
      if (!d || typeof d !== 'object' || Array.isArray(d)) return null;
      const sev = typeof d.severity === 'string' ? d.severity.trim().toLowerCase() : '';
      if (!['minor', 'major', 'critical'].includes(sev)) return null;
      if (sev === 'major' || sev === 'critical') derivedMajorDefectVeto = true;
    }
  }
  const finalRubricVeto = Boolean(audit.rubricVeto === true || derivedRubricVeto);
  const finalMajorDefectVeto = Boolean(audit.majorDefectVeto === true || derivedMajorDefectVeto);
  const finalShapeVeto = Boolean(audit.shapeVeto === true || derivedShapeVeto);
  // Fail closed on contradictory V2 audit flags or orphaned non-threshold vetoReasons.
  if (audit.majorDefectVeto === false && derivedMajorDefectVeto) return null;
  if (audit.rubricVeto === false && derivedRubricVeto) return null;
  if (audit.shapeVeto === false && derivedShapeVeto) return null;
  if (Array.isArray(audit.vetoReasons)) {
    if (audit.vetoReasons.includes('blind_major_defect') && !finalMajorDefectVeto) return null;
    if (audit.vetoReasons.includes('blind_rubric_floor') && !finalRubricVeto) return null;
    if (audit.vetoReasons.includes('blind_3d_shape') && !finalShapeVeto) return null;
    if (audit.vetoReasons.includes('blind_proof_verification_failed') ||
        audit.vetoReasons.includes('blind_critic_unavailable') ||
        audit.vetoReasons.includes('corrupt_audit_record')) return null;
  }
  return {
    agentScore: expectedScore,
    rubric,
    weakest,
    rubricVeto: finalRubricVeto,
    majorDefectVeto: finalMajorDefectVeto,
    shapeVeto: finalShapeVeto,
    shapeScore: stage === 'clay' ? Math.min(rubric.shape, rubric.volume) : null,
  };
}

export function evaluateQuality(receipt, audit, settings) {
  if (!receipt || !modelStages.includes(receipt.stage)) return null;
  const stage = receipt.stage;
  const protocol = receipt.qualityProtocol ?? 2;
  const invalidProtocol = hasInvalidQualityProtocol(receipt) || hasInvalidQualityProtocol(audit) ||
    (audit?.qualityProtocol !== undefined && audit.qualityProtocol !== protocol);
  const cfg = settings ? modelSettings(settings) : modelSettings();
  const target = cfg[stage + 'Threshold'];
  const isValidOptionalScore = val =>
    val === undefined || val === null || (typeof val === 'number' && Number.isFinite(val) && val >= 0 && val <= 100);
  const VALID_ORTHO_DEMOTION_VIEWS = new Set(['front', 'back', 'left', 'right', 'top', 'bottom', 'side']);
  const isValidDemotedViewItem = item => {
    if (typeof item === 'string') return VALID_ORTHO_DEMOTION_VIEWS.has(item);
    if (item && typeof item === 'object' && !Array.isArray(item)) {
      return typeof item.view === 'string' && VALID_ORTHO_DEMOTION_VIEWS.has(item.view);
    }
    return false;
  };

  const invalidReceiptScore = !isValidOptionalScore(receipt.score) ||
    (Object.hasOwn(receipt, 'scriptScore') && !isValidOptionalScore(receipt.scriptScore));
  // P1-01 idempotency: always read raw deterministic scriptScore, never an already-fused effectiveScore.
  const rawScore = Object.hasOwn(receipt, 'scriptScore') ? receipt.scriptScore : receipt.score;
  const scriptScore = (!invalidReceiptScore && typeof rawScore === 'number') ? rawScore : null;

  const invalidDemotedViews = Boolean(
    audit && audit.demotedViews !== undefined && audit.demotedViews !== null &&
    (!Array.isArray(audit.demotedViews) || audit.demotedViews.some(v => !isValidDemotedViewItem(v)))
  );
  const hasDemotions = !invalidDemotedViews && Array.isArray(audit?.demotedViews) && audit.demotedViews.length > 0;
  const invalidPostDemotionScore = Boolean(
    audit && (
      !isValidOptionalScore(audit.postDemotionScore) ||
      (!hasDemotions && audit.postDemotionScore !== undefined && audit.postDemotionScore !== null)
    )
  );
  const postDemotionScore = (!invalidPostDemotionScore && typeof audit?.postDemotionScore === 'number')
    ? audit.postDemotionScore
    : null;
  const invalidGateBinding = Boolean(
    audit && (
      (audit.gateBound !== undefined && typeof audit.gateBound !== 'boolean') ||
      (audit.gateBound === false && (
        audit.gateRevision != null ||
        audit.gateTrustedHash != null ||
        audit.committedTrustedViews != null ||
        audit.gateReconcileVersion != null ||
        Object.hasOwn(audit, 'reconciledScriptScore')
      )) ||
      (audit.gateRevision !== undefined && audit.gateRevision !== null &&
        (!Number.isInteger(audit.gateRevision) || audit.gateRevision < 1)) ||
      (audit.gateTrustedHash !== undefined && audit.gateTrustedHash !== null &&
        (typeof audit.gateTrustedHash !== 'string' || !/^[a-f0-9]{64}$/i.test(audit.gateTrustedHash))) ||
      (audit.committedTrustedViews !== undefined && audit.committedTrustedViews !== null &&
        (!Array.isArray(audit.committedTrustedViews) ||
         audit.committedTrustedViews.some(v => typeof v !== 'string' || !VALID_ORTHO_DEMOTION_VIEWS.has(v)))) ||
      (audit.evaluatedViews !== undefined && audit.evaluatedViews !== null &&
        (!Array.isArray(audit.evaluatedViews) ||
         audit.evaluatedViews.some(v => typeof v !== 'string' || !VALID_ORTHO_DEMOTION_VIEWS.has(v)))) ||
      (audit.gateReconcileVersion !== undefined && audit.gateReconcileVersion !== null &&
        (!Number.isInteger(audit.gateReconcileVersion) || audit.gateReconcileVersion < 1))
    )
  );
  const hasReconciledScore = Boolean(audit && Object.hasOwn(audit, 'reconciledScriptScore'));
  const invalidReconciledScore = Boolean(
    hasReconciledScore && (
      hasDemotions ||
      !isValidOptionalScore(audit.reconciledScriptScore) ||
      !Array.isArray(audit?.committedTrustedViews) ||
      audit.committedTrustedViews.length === 0 ||
      (audit.gateRevision == null && audit.gateTrustedHash == null)
    )
  );
  const hasGateReconciled = hasDemotions || (!invalidReconciledScore && hasReconciledScore);
  const reconciledScriptScore = (!invalidReconciledScore && hasReconciledScore && typeof audit.reconciledScriptScore === 'number')
    ? audit.reconciledScriptScore
    : null;
  const invalidScoreOrDemotion = invalidReceiptScore || invalidDemotedViews || invalidPostDemotionScore || invalidGateBinding || invalidReconciledScore;
  // P2-02 & P2-04 & Round 52 P1-04/P1-06: once views are demoted or reconciled to a committed gate set,
  // NEVER fall back to stale receipt scriptScore; out-of-range/unbacked/incomplete scores fail closed.
  const scoringBase = invalidScoreOrDemotion
    ? null
    : (hasDemotions ? postDemotionScore : (hasReconciledScore ? reconciledScriptScore : scriptScore));

  const flatExtrusionVeto = hasGateReconciled && typeof audit?.flatExtrusionVeto === 'boolean'
    ? audit.flatExtrusionVeto
    : Boolean(receipt.flatExtrusionVeto || receipt.quality?.flatExtrusionVeto || audit?.flatExtrusionVeto);
  const coloringVeto = receipt.coloringVeto === true || receipt.quality?.coloringVeto === true || audit?.coloringVeto === true;
  const referenceHullVeto = Boolean(
    receipt.referenceHullVeto || receipt.quality?.referenceHullVeto || audit?.referenceHullVeto
  );

  const isValidClaySubscoresObject = obj => {
    if (obj === undefined || obj === null) return true;
    if (typeof obj !== 'object' || Array.isArray(obj)) return false;
    if (!isValidOptionalScore(obj.geometryFitPct) || !isValidOptionalScore(obj.true3dStructurePct)) return false;
    // Empty `{}` without any finite subscore is invalid and must never mask receipt subscores (P2-03).
    return typeof obj.geometryFitPct === 'number' || typeof obj.true3dStructurePct === 'number';
  };
  const receiptClaySub = receipt.quality?.claySubscores;
  const auditClaySub = audit?.claySubscores;
  const contradictReceiptSub = Boolean(
    !hasGateReconciled &&
    receiptClaySub && typeof receiptClaySub === 'object' && !Array.isArray(receiptClaySub) &&
    auditClaySub && typeof auditClaySub === 'object' && !Array.isArray(auditClaySub) && (
      (typeof receiptClaySub.geometryFitPct === 'number' &&
        (auditClaySub.geometryFitPct === null ||
         (typeof auditClaySub.geometryFitPct === 'number' && Math.abs(auditClaySub.geometryFitPct - receiptClaySub.geometryFitPct) > 0.11))) ||
      (typeof receiptClaySub.true3dStructurePct === 'number' &&
        (auditClaySub.true3dStructurePct === null ||
         (typeof auditClaySub.true3dStructurePct === 'number' && Math.abs(auditClaySub.true3dStructurePct - receiptClaySub.true3dStructurePct) > 0.11)))
    )
  );
  const invalidSubscores = !isValidClaySubscoresObject(receiptClaySub) ||
    !isValidClaySubscoresObject(auditClaySub) ||
    contradictReceiptSub;
  const mergeSubField = key => {
    const rVal = typeof receiptClaySub?.[key] === 'number' ? receiptClaySub[key] : null;
    const aVal = typeof auditClaySub?.[key] === 'number' ? auditClaySub[key] : null;
    if (rVal !== null && aVal !== null) return Math.min(rVal, aVal);
    return rVal !== null ? rVal : aVal;
  };
  let sub = null;
  if (!invalidSubscores) {
    if (hasGateReconciled) {
      sub = auditClaySub || null;
    } else {
      const mergedGeo = mergeSubField('geometryFitPct');
      const merged3d = mergeSubField('true3dStructurePct');
      if (mergedGeo !== null || merged3d !== null) {
        sub = {
          ...(mergedGeo !== null ? {geometryFitPct: mergedGeo} : {}),
          ...(merged3d !== null ? {true3dStructurePct: merged3d} : {}),
        };
      }
    }
  }
  const geoFitFloor = Math.min(80, target - 10);
  const true3dFloor = Math.min(75, target - 15);
  const claySubscoreVeto = stage === 'clay' && Boolean(
    !invalidSubscores && sub && (
      (Number.isFinite(sub.geometryFitPct) && sub.geometryFitPct < geoFitFloor) ||
      (Number.isFinite(sub.true3dStructurePct) && sub.true3dStructurePct < true3dFloor)
    )
  );

  const scriptFloor = Math.max(0, target - 6);
  const scriptFloorBlocked = !Number.isFinite(scoringBase) || scoringBase < scriptFloor;

  const hasMirrorField = receipt.mirroredFrom !== undefined && receipt.mirroredFrom !== null && receipt.mirroredFrom !== '';
  const validMirrorUuid = hasMirrorField && typeof receipt.mirroredFrom === 'string' && uuid.test(receipt.mirroredFrom);
  const invalidMirrorField = hasMirrorField && !validMirrorUuid;

  const badVetoReasonsField = Boolean(
    audit && audit.vetoReasons !== undefined &&
    (!Array.isArray(audit.vetoReasons) || audit.vetoReasons.some(r => typeof r !== 'string'))
  );
  let unverifiedDefectCorrupt = false;
  let unverifiedMajorDefect = Boolean(audit?.majorDefectVeto === true);
  if (audit && audit.blindDefects !== undefined) {
    if (!Array.isArray(audit.blindDefects)) {
      unverifiedDefectCorrupt = true;
    } else {
      for (const d of audit.blindDefects) {
        if (!d || typeof d !== 'object' || Array.isArray(d)) { unverifiedDefectCorrupt = true; break; }
        const sev = typeof d.severity === 'string' ? d.severity.trim().toLowerCase() : '';
        if (!['minor', 'major', 'critical'].includes(sev)) { unverifiedDefectCorrupt = true; break; }
        if (sev === 'major' || sev === 'critical') unverifiedMajorDefect = true;
      }
    }
  }

  // P1-03: unified structural validation of blind critic record; no production test-stub exemption (P1-02).
  const verifiedBlind = (!audit?.corruptAudit && !badVetoReasonsField && !unverifiedDefectCorrupt)
    ? validateBlindRubricStructure(stage, audit, protocol)
    : null;
  const malformedVerifiedClaim = Boolean(audit?.proofVerified === true && !verifiedBlind);
  const blindCriticUnavailable = Boolean(audit?.blindCriticUnavailable === true);
  const proofVeto = Boolean(audit?.blindProofFailed === true);
  const auditRequired = Boolean(
    !validMirrorUuid &&
    (receipt.auditRequired === true || receipt.quality?.auditRequired === true)
  );
  let proofVerified = Boolean(!audit?.corruptAudit && !invalidMirrorField && verifiedBlind);

  const agentScore = proofVerified ? verifiedBlind.agentScore : null;
  const rubric = proofVerified ? verifiedBlind.rubric : null;
  const weakest = proofVerified ? verifiedBlind.weakest : null;
  const agentFloor = Math.min(70, target);
  const agentFloorBlocked = proofVerified && agentScore < agentFloor;
  const rubricVeto = proofVerified ? verifiedBlind.rubricVeto : Boolean(audit?.rubricVeto === true);
  const majorDefectVeto = proofVerified ? verifiedBlind.majorDefectVeto : unverifiedMajorDefect;
  const shapeVeto = proofVerified ? verifiedBlind.shapeVeto : Boolean(audit?.shapeVeto === true);
  const shapeScore = proofVerified && verifiedBlind.shapeScore != null
    ? verifiedBlind.shapeScore
    : (Number.isFinite(audit?.shapeScore) ? audit.shapeScore : null);

  // Check static (threshold-independent) vetoReasons consistency across ALL audit records (with or without proofVerified).
  const DYNAMIC_VETO_REASONS = new Set([
    'script_floor', 'agent_floor', 'clay_3d_subscore_floor', 'post_demotion_below_floor',
  ]);
  const STATIC_VETO_CHECKS = {
    flat_extrusion: flatExtrusionVeto,
    reference_hull_copied: referenceHullVeto,
    coloring_veto: coloringVeto,
    blind_major_defect: majorDefectVeto,
    blind_rubric_floor: rubricVeto,
    blind_3d_shape: shapeVeto,
    blind_proof_verification_failed: proofVeto,
    blind_critic_unavailable: blindCriticUnavailable,
    missing_required_audit: !proofVerified && auditRequired,
    corrupt_audit_record: false,
  };
  const recordedReasons = Array.isArray(audit?.vetoReasons) ? audit.vetoReasons : [];
  const orphanStaticReason = recordedReasons.some(reason => {
    if (DYNAMIC_VETO_REASONS.has(reason)) return false;
    if (Object.hasOwn(STATIC_VETO_CHECKS, reason)) return !STATIC_VETO_CHECKS[reason];
    return true; // any unknown or mirror-corruption reason in a non-corrupt audit fails closed
  });

  const corruptAudit = Boolean(
    audit?.corruptAudit === true ||
    invalidProtocol || invalidScoreOrDemotion ||
    invalidSubscores ||
    invalidMirrorField ||
    badVetoReasonsField ||
    unverifiedDefectCorrupt ||
    malformedVerifiedClaim ||
    orphanStaticReason
  );
  if (corruptAudit) proofVerified = false;

  const missingRequiredAudit = Boolean(
    auditRequired && !proofVerified && !corruptAudit && !blindCriticUnavailable && !proofVeto
  );

  const demotionVeto = (hasDemotions || (hasGateReconciled && scoringBase === null))
    ? (proofVerified ? scriptFloorBlocked : (!Number.isFinite(scoringBase) || scoringBase < target))
    : Boolean(!proofVerified && audit?.demotionVeto === true && (!Number.isFinite(scoringBase) || scoringBase < target));

  const hardVeto = Boolean(
    corruptAudit || blindCriticUnavailable ||
    flatExtrusionVeto || referenceHullVeto || coloringVeto || claySubscoreVeto ||
    rubricVeto || shapeVeto || majorDefectVeto || proofVeto || demotionVeto
  );

  let qualitySource = corruptAudit ? 'corrupt_record' : (missingRequiredAudit ? 'pending_audit' : 'script_only');
  let fusedScore = null;
  let waiverEligible = false;
  let waiverApplied = false;
  let effectiveScore = corruptAudit ? null : scoringBase;

  if (proofVerified && Number.isFinite(scoringBase)) {
    qualitySource = 'dual_track';
    // Integer-scaled exact decimal arithmetic with half-up rounding to 0.1 precision (`Round 49 P2-02`,
    // eliminating IEEE-754 drift such as `0.70 * 95.5 + 0.30 * 77 = 89.94999999999999` -> `89.9` vs `90.0`)!
    const baseMilli = Math.round(scoringBase * 1000);
    const agentMilli = Math.round(agentScore * 1000);
    fusedScore = Math.floor((7 * baseMilli + 3 * agentMilli + 500) / 1000) / 10;
    const waiverEv = hasGateReconciled
      ? (audit?.waiverEvidence || null)
      : (audit?.waiverEvidence || receipt.quality?.waiverEvidence || null);
    const minorMismatch = Boolean(waiverEv?.minor_projection_mismatch === true);
    const hasVerifiedClay3d = stage !== 'clay' || Boolean(
      Number.isFinite(sub?.true3dStructurePct) && sub.true3dStructurePct >= Math.max(82, true3dFloor) &&
      Number.isFinite(waiverEv?.mean_true_3d_structure_pct) && waiverEv.mean_true_3d_structure_pct >= 82
    );
    waiverEligible = Boolean(
      !hardVeto && !missingRequiredAudit && !scriptFloorBlocked && !agentFloorBlocked &&
      hasVerifiedClay3d &&
      target >= 85 && target <= 95 &&
      scoringBase >= scriptFloor && scoringBase < target &&
      agentScore >= 94 && (weakest ?? 0) >= 9 &&
      fusedScore >= target - 3 &&
      minorMismatch
    );
    waiverApplied = waiverEligible && fusedScore < target;
    effectiveScore = waiverApplied ? target : fusedScore;
  }

  const floorBlocked = proofVerified ? (scriptFloorBlocked || agentFloorBlocked) : false;
  const passed = Boolean(
    !hardVeto && !missingRequiredAudit && !floorBlocked &&
    Number.isFinite(effectiveScore) && effectiveScore >= target && effectiveScore <= 100
  );

  const vetoReasons = [];
  if (corruptAudit) vetoReasons.push('corrupt_audit_record');
  if (blindCriticUnavailable) vetoReasons.push('blind_critic_unavailable');
  if (missingRequiredAudit) vetoReasons.push('missing_required_audit');
  if (coloringVeto) vetoReasons.push('coloring_veto');
  if (referenceHullVeto) vetoReasons.push('reference_hull_copied');
  if (flatExtrusionVeto) vetoReasons.push('flat_extrusion');
  if (claySubscoreVeto) vetoReasons.push('clay_3d_subscore_floor');
  if (shapeVeto) vetoReasons.push('blind_3d_shape');
  if (rubricVeto) vetoReasons.push('blind_rubric_floor');
  if (majorDefectVeto) vetoReasons.push('blind_major_defect');
  if (proofVeto) vetoReasons.push('blind_proof_verification_failed');
  if (demotionVeto) vetoReasons.push('post_demotion_below_floor');
  if (proofVerified && scriptFloorBlocked) vetoReasons.push('script_floor');
  if (proofVerified && agentFloorBlocked) vetoReasons.push('agent_floor');

  return {
    stage,
    target,
    qualitySource,
    scriptScore,
    postDemotionScore,
    scoringBase,
    agentScore,
    rubric,
    weakest,
    fusedScore,
    effectiveScore,
    waiverEligible,
    waiverApplied,
    passed,
    hardVeto,
    corruptAudit,
    blindCriticUnavailable,
    missingRequiredAudit,
    floorBlocked,
    flatExtrusionVeto,
    referenceHullVeto,
    coloringVeto,
    claySubscoreVeto,
    shapeVeto,
    shapeScore,
    rubricVeto,
    majorDefectVeto,
    proofVeto,
    demotionVeto,
    scriptFloor,
    scriptFloorBlocked,
    agentFloorBlocked,
    proofVerified,
    vetoReasons,
  };
}

function extractSafeParentIds(rec, {excludeId = ''} = {}) {
  if (!rec || typeof rec !== 'object') return {ok: false, ids: []};
  if (rec.parent !== undefined && rec.parent !== null && rec.parent !== '' && (typeof rec.parent !== 'string' || !uuid.test(rec.parent))) {
    return {ok: false, ids: []};
  }
  if (rec.parents !== undefined && rec.parents !== null && !Array.isArray(rec.parents)) {
    return {ok: false, ids: []};
  }
  const ids = [];
  if (typeof rec.parent === 'string' && rec.parent && rec.parent !== excludeId) ids.push(rec.parent);
  if (Array.isArray(rec.parents)) {
    for (const pid of rec.parents) {
      if (typeof pid !== 'string' || !uuid.test(pid)) return {ok: false, ids: []};
      if (pid !== excludeId && !ids.includes(pid)) ids.push(pid);
    }
  }
  return {ok: true, ids};
}

const hasArtifactCrypto = rec => Boolean(
  rec && (Object.hasOwn(rec, 'sha256') || Object.hasOwn(rec, 'parentHashes') ||
    Object.hasOwn(rec, 'fingerprint') || Object.hasOwn(rec, 'resources'))
);

export function checkpointEvidenceNames(protocol) {
  const names = ['render_iso_back.png', 'render_underside.png', 'diagnostics.json', 'geometry/scene_bounds.json'];
  if (protocol >= 3) names.push('refs.json', 'render_left.png', 'render_top.png', '.gate-snapshot/view_gate.json');
  return names;
}

export const hasInvalidQualityProtocol = rec => Boolean(
  rec && rec.qualityProtocol !== undefined && rec.qualityProtocol !== null &&
  (typeof rec.qualityProtocol !== 'number' || !Number.isFinite(rec.qualityProtocol))
);

const isModernQualityRecord = rec => Boolean(
  rec && (
    (typeof rec.qualityProtocol === 'number' && Number.isFinite(rec.qualityProtocol) && rec.qualityProtocol >= 2) ||
    rec.auditRequired === true ||
    Object.hasOwn(rec, 'evidenceHashes')
  )
);

const isFormalMeshRecord = rec => Boolean(
  rec && (
    isModernQualityRecord(rec) ||
    Object.hasOwn(rec, 'resources') ||
    Object.hasOwn(rec, 'fingerprint') ||
    Object.hasOwn(rec, 'reviewHashes')
  )
);

const hasMeshDiskClaim = rec => Boolean(
  rec && (rec.sha256 !== undefined || isFormalMeshRecord(rec))
);

const hasModernAuditRecord = audit => Boolean(
  audit && (
    audit.corruptAudit ||
    Object.hasOwn(audit, 'proofVerified') ||
    Object.hasOwn(audit, 'rubric') ||
    Object.hasOwn(audit, 'qualitySource') ||
    Object.hasOwn(audit, 'demotedViews') ||
    Object.hasOwn(audit, 'postDemotionScore')
  )
);

export function createQualityCache() {
  return {
    receipts: new Map(),
    audits: new Map(),
    diskIntegrity: new Map(),
    artifacts: new Map(),
    artifactsSeen: new Map(),
    workspaceScan: null,
    formalIndex: null,
    resolved: new Map(),
  };
}

function settingsCacheKey(settings) {
  if (!settings) return 'default';
  const cfg = modelSettings(settings);
  return `${cfg.clayThreshold}:${cfg.coloringThreshold}:${cfg.materialThreshold}`;
}

function readReceiptCached(dir, id, cache = null) {
  if (!dir || typeof id !== 'string' || !uuid.test(id)) return Promise.resolve(null);
  if (cache?.receipts.has(id)) return cache.receipts.get(id);
  const p = readReceipt(dir, id).catch(() => null);
  if (cache) cache.receipts.set(id, p);
  return p;
}

function readAuditCached(dir, id, cache = null) {
  if (!dir || typeof id !== 'string' || !uuid.test(id)) return Promise.resolve(null);
  if (cache?.audits.has(id)) return cache.audits.get(id);
  const p = readAuditRecord(dir, id);
  if (cache) cache.audits.set(id, p);
  return p;
}

function verifyArtifactCached(dir, id, cache = null) {
  if (!dir || typeof id !== 'string' || !uuid.test(id)) return Promise.resolve(false);
  if (cache?.artifacts.has(id)) return cache.artifacts.get(id);
  const p = artifactCheckpoint(dir, id, cache ? cache.artifactsSeen : new Map()).then(() => true, () => false);
  if (cache) cache.artifacts.set(id, p);
  return p;
}

// Scan only committed checkpoints (where receipt.json already exists on disk).
// Uncommitted in-progress build/assemble temporary UUID directories have no receipt.json (ENOENT)
// and must never be mistaken for corrupted receipts (REG-P2-06).
async function readCommittedWorkspaceReceipts(dir, cache = null) {
  if (!dir) return {ok: true, receipts: []};
  if (cache?.workspaceScan) return cache.workspaceScan;
  const run = (async () => {
    let names = [];
    try { names = await fs.readdir(dir); } catch { return {ok: false, receipts: []}; }
    const rolledBack = await readRolledBackSet(dir, names).catch(() => null);
    const receipts = [];
    for (const name of names) {
      if (!uuid.test(name)) continue;
      if (rolledBack ? rolledBack.has(name) : await isRolledBackCheckpoint(dir, name)) continue;
      const folder = path.join(dir, name);
      const folderStat = await fs.lstat(folder).catch(() => null);
      if (!folderStat?.isDirectory()) continue;
      try {
        const receiptStat = await fs.lstat(path.join(folder, 'receipt.json'));
        if (!receiptStat.isFile()) return {ok: false, receipts: []};
      } catch (e) {
        if (e?.code === 'ENOENT') continue; // uncommitted in-progress folder
        return {ok: false, receipts: []};
      }
      const rec = await readReceiptCached(dir, name, cache);
      if (!rec) return {ok: false, receipts: []};
      receipts.push(rec);
    }
    receipts.sort((a, b) => safeCreatedAt(a).localeCompare(safeCreatedAt(b)));
    return {ok: true, receipts};
  })();
  if (cache) cache.workspaceScan = run;
  return run;
}

async function verifyBomLineageWithDepth(dir, bomRec, {
  requireSigned = false,
  workspaceScan = null,
  cache = null,
  inheritedVisiting = null,
  memo = new Map(),
  counter = {count: 0},
} = {}) {
  const activeCache = cache || createQualityCache();
  const fail = {ok: false, maxDepth: Infinity};
  if (!bomRec || bomRec.stage !== 'bom') return fail;
  if (!extractSafeParentIds(bomRec).ok) return fail;
  try {
    validateArtifactMetadata(bomRec);
  } catch {
    return fail;
  }
  const baseDepth = inheritedVisiting ? inheritedVisiting.size : 0;
  if (baseDepth >= MAX_LINEAGE_NODES) return fail;
  let mustBeSigned = Boolean(requireSigned || hasArtifactCrypto(bomRec));
  if (!mustBeSigned && dir) {
    const scan = workspaceScan || await readCommittedWorkspaceReceipts(dir, activeCache);
    if (!scan.ok) return fail;
    const bomCreator = typeof bomRec.createdBy === 'string' ? bomRec.createdBy : '';
    mustBeSigned = scan.receipts.some(r =>
      ((artifactStages.includes(r.stage) && hasArtifactCrypto(r)) || isModernQualityRecord(r)) && (
        (bomCreator && r.createdBy === bomCreator) ||
        r.parent === bomRec.id ||
        (Array.isArray(r.parents) && r.parents.includes(bomRec.id)) ||
        Boolean(r.parentHashes && typeof r.parentHashes === 'object' && Object.hasOwn(r.parentHashes, bomRec.id))
      )
    );
  }
  if (dir && mustBeSigned) {
    if (!await verifyArtifactCached(dir, bomRec.id, activeCache)) return fail;
  }
  if (!dir) return {ok: true, maxDepth: 1};

  const visiting = new Set(inheritedVisiting || []);
  if (bomRec.id) {
    if (visiting.has(bomRec.id)) return fail;
    visiting.add(bomRec.id);
  }

  async function walkAncestor(id, expectSignedAnc) {
    if (visiting.has(id)) return fail;
    const depthBefore = visiting.size;
    const cacheKey = `bomAnc:${id}:${expectSignedAnc ? 1 : 0}`;
    if (memo.has(cacheKey)) {
      const cached = memo.get(cacheKey);
      return (cached.ok && depthBefore + cached.maxDepth <= MAX_LINEAGE_NODES) ? cached : fail;
    }
    if (depthBefore >= MAX_LINEAGE_NODES) return fail;
    if (++counter.count > MAX_TOTAL_LINEAGE_NODES) return fail;
    visiting.add(id);
    try {
      const anc = await readReceiptCached(dir, id, activeCache);
      if (!anc) return fail;
      const next = extractSafeParentIds(anc, {excludeId: typeof anc.mirroredFrom === 'string' ? anc.mirroredFrom : ''});
      if (!next.ok) return fail;
      let nextSigned = expectSignedAnc;
      if (artifactStages.includes(anc.stage)) {
        try { validateArtifactMetadata(anc); } catch { return fail; }
        const ancSigned = Boolean(expectSignedAnc || hasArtifactCrypto(anc));
        if (ancSigned) {
          if (!await verifyArtifactCached(dir, anc.id, activeCache)) return fail;
        }
        nextSigned = ancSigned;
      }
      let maxChildDepth = 0;
      for (const pid of next.ids) {
        const sub = await walkAncestor(pid, nextSigned);
        if (!sub.ok) return fail;
        if (sub.maxDepth > maxChildDepth) maxChildDepth = sub.maxDepth;
      }
      const maxDepth = 1 + maxChildDepth;
      if (depthBefore + maxDepth > MAX_LINEAGE_NODES) return fail;
      const res = {ok: true, maxDepth};
      memo.set(cacheKey, res);
      return res;
    } finally {
      visiting.delete(id);
    }
  }

  let maxAncDepth = 0;
  for (const pid of extractSafeParentIds(bomRec).ids) {
    const sub = await walkAncestor(pid, mustBeSigned);
    if (!sub.ok) return fail;
    if (sub.maxDepth > maxAncDepth) maxAncDepth = sub.maxDepth;
  }
  const totalFromBom = 1 + maxAncDepth;
  if (baseDepth + totalFromBom > MAX_LINEAGE_NODES) return fail;
  return {ok: true, maxDepth: totalFromBom};
}

async function verifyBomLineageRecord(dir, bomRec, opts = {}) {
  return (await verifyBomLineageWithDepth(dir, bomRec, opts)).ok;
}

export async function findSingleLineageBom(dir, startRec, {excludeId = '', requireSigned = false, cache = null} = {}) {
  if (!dir || !startRec) return {ok: true, bom: null};
  const activeCache = cache || createQualityCache();
  const initial = extractSafeParentIds(startRec, {excludeId});
  if (!initial.ok) return {ok: false, bom: null};
  const memo = new Map();
  const visiting = new Set(startRec.id ? [startRec.id] : []);
  const counter = {count: 0};
  const startSigned = Boolean(
    requireSigned || isModernQualityRecord(startRec) ||
    (artifactStages.includes(startRec.stage) && hasArtifactCrypto(startRec))
  );
  const fail = {ok: false, bom: null, maxDepth: Infinity};

  async function dfs(id, signedDownstream) {
    if (visiting.has(id)) return fail;
    const depthBefore = visiting.size;
    const cacheKey = `dfs:${id}:${signedDownstream ? 1 : 0}`;
    if (memo.has(cacheKey)) {
      const cached = memo.get(cacheKey);
      return (cached.ok && depthBefore + cached.maxDepth <= MAX_LINEAGE_NODES) ? cached : fail;
    }
    if (depthBefore >= MAX_LINEAGE_NODES) return fail;
    if (++counter.count > MAX_TOTAL_LINEAGE_NODES) return fail;
    visiting.add(id);
    try {
      const rec = await readReceiptCached(dir, id, activeCache);
      // Explicitly referenced parent checkpoint missing or unreadable on disk -> fail closed!
      if (!rec) return fail;
      let branchSigned = Boolean(signedDownstream || isModernQualityRecord(rec));
      if (artifactStages.includes(rec.stage) && rec.stage !== 'bom') {
        try { validateArtifactMetadata(rec); } catch { return fail; }
        if (signedDownstream || hasArtifactCrypto(rec)) {
          if (!await verifyArtifactCached(dir, rec.id, activeCache)) return fail;
          branchSigned = true;
        }
      }
      if (rec.stage === 'bom') {
        const priorVisiting = new Set(visiting);
        priorVisiting.delete(id);
        const bomCheck = await verifyBomLineageWithDepth(dir, rec, {
          requireSigned: branchSigned,
          cache: activeCache,
          inheritedVisiting: priorVisiting,
          memo,
          counter,
        });
        if (!bomCheck.ok) return fail;
        const res = {ok: true, bom: rec, maxDepth: bomCheck.maxDepth};
        memo.set(cacheKey, res);
        return res;
      }
      const next = extractSafeParentIds(rec, {excludeId: typeof rec.mirroredFrom === 'string' ? rec.mirroredFrom : ''});
      if (!next.ok) return fail;
      let foundBom = null;
      let maxChildDepth = 0;
      for (const pid of next.ids) {
        const sub = await dfs(pid, branchSigned);
        if (!sub.ok) return fail;
        if (sub.maxDepth > maxChildDepth) maxChildDepth = sub.maxDepth;
        if (sub.bom) {
          if (foundBom && foundBom.id !== sub.bom.id) return fail;
          foundBom = sub.bom;
        }
      }
      const maxDepth = 1 + maxChildDepth;
      if (depthBefore + maxDepth > MAX_LINEAGE_NODES) return fail;
      const res = {ok: true, bom: foundBom, maxDepth};
      memo.set(cacheKey, res);
      return res;
    } finally {
      visiting.delete(id);
    }
  }

  let found = null;
  let maxRootChild = 0;
  const rootBaseDepth = visiting.size;
  for (const pid of initial.ids) {
    const res = await dfs(pid, startSigned);
    if (!res.ok) return {ok: false, bom: null};
    if (res.maxDepth > maxRootChild) maxRootChild = res.maxDepth;
    if (res.bom) {
      if (found && found.id !== res.bom.id) return {ok: false, bom: null};
      found = res.bom;
    }
  }
  if (rootBaseDepth + maxRootChild > MAX_LINEAGE_NODES) return {ok: false, bom: null};
  return {ok: true, bom: found};
}

async function findCreatedByWorkspaceBom(dir, creatorRun, {requireSigned = false, cache = null} = {}) {
  if (!dir || typeof creatorRun !== 'string' || !creatorRun) return {ok: true, bom: null};
  const scan = await readCommittedWorkspaceReceipts(dir, cache);
  if (!scan.ok) return {ok: false, bom: null};
  const boms = [];
  for (const rec of scan.receipts) {
    if (rec.stage === 'bom' && rec.createdBy === creatorRun) {
      if (!await verifyBomLineageRecord(dir, rec, {requireSigned, workspaceScan: scan, cache})) return {ok: false, bom: null};
      boms.push(rec);
    }
  }
  return {ok: true, bom: boms.at(-1) || null};
}

async function getWorkspaceFormalIndex(dir, cache = null) {
  if (!dir) return {formalIds: new Set(), formalCreators: new Set()};
  if (cache?.formalIndex) return cache.formalIndex;
  const build = (async () => {
    const formalIds = new Set();
    const formalCreators = new Set();
    let names = [];
    try { names = await fs.readdir(dir); } catch { return {formalIds, formalCreators}; }

    const normId = id => id.toLowerCase();
    const normCreator = c => (uuid.test(c) ? c.toLowerCase() : c);
    const adj = new Map();
    const link = (a, b) => {
      if (!a || !b || a === b) return;
      let sa = adj.get(a);
      if (!sa) { sa = new Set(); adj.set(a, sa); }
      sa.add(b);
      let sb = adj.get(b);
      if (!sb) { sb = new Set(); adj.set(b, sb); }
      sb.add(a);
    };
    const seeds = new Set();
    const auditFileIds = new Set();

    const isRegularNonSymlinkFile = async filePath => {
      const st = await fs.lstat(filePath).catch(() => null);
      return Boolean(st && !st.isSymbolicLink() && st.isFile());
    };

    for (const name of names) {
      const mAudit = /^audit-([a-f0-9-]{36})\.json$/i.exec(name);
      if (mAudit) {
        const aid = normId(mAudit[1]);
        auditFileIds.add(aid);
        seeds.add(`id:${aid}`);
      }
      const mPolicy = /^quality-([a-f0-9-]{36})\.json$/i.exec(name);
      if (mPolicy && await isRegularNonSymlinkFile(path.join(dir, name))) {
        seeds.add(`c:${normId(mPolicy[1])}`);
      }
      const mRefine = /^refine-([a-f0-9-]{36})$/i.exec(name);
      if (mRefine) {
        const branchRunId = normId(mRefine[1]);
        const refinePath = path.join(dir, name);
        const st = await fs.lstat(refinePath).catch(() => null);
        if (st && !st.isSymbolicLink() && st.isDirectory()) {
          // Only recognize a policy file strictly bound to this exact branch run (`refine-<run>/quality-<run>.json`)!
          const expectedPolicyName = `quality-${branchRunId}.json`;
          const branchNames = await fs.readdir(refinePath).catch(() => []);
          for (const bName of branchNames) {
            if (bName.toLowerCase() === expectedPolicyName &&
                await isRegularNonSymlinkFile(path.join(refinePath, bName))) {
              seeds.add(`c:${branchRunId}`);
            }
          }
        }
      }
    }

    const refsOf = r => {
      const out = [];
      if (typeof r.parent === 'string' && uuid.test(r.parent)) out.push(normId(r.parent));
      if (Array.isArray(r.parents)) {
        for (const p of r.parents) if (typeof p === 'string' && uuid.test(p)) out.push(normId(p));
      }
      if (typeof r.mirroredFrom === 'string' && uuid.test(r.mirroredFrom)) out.push(normId(r.mirroredFrom));
      if (Array.isArray(r.components)) {
        for (const c of r.components) if (c && typeof c.id === 'string' && uuid.test(c.id)) out.push(normId(c.id));
      }
      if (r.parentHashes && typeof r.parentHashes === 'object' && !Array.isArray(r.parentHashes)) {
        for (const k of Object.keys(r.parentHashes)) if (uuid.test(k)) out.push(normId(k));
      }
      return out;
    };

    const rolledBack = await readRolledBackSet(dir, names).catch(() => null);
    for (const name of names) {
      if (!uuid.test(name)) continue;
      if (rolledBack ? rolledBack.has(name) : await isRolledBackCheckpoint(dir, name)) continue;
      const rec = await readReceiptCached(dir, name, cache);
      if (!rec) continue;
      const recId = normId(typeof rec.id === 'string' && uuid.test(rec.id) ? rec.id : name);
      const idNode = `id:${recId}`;
      if (typeof rec.createdBy === 'string' && rec.createdBy) {
        link(idNode, `c:${normCreator(rec.createdBy)}`);
      }
      for (const refId of refsOf(rec)) {
        link(idNode, `id:${refId}`);
      }
      const hasAuditFile = auditFileIds.has(recId) || auditFileIds.has(normId(name));
      const directFormal = Boolean(
        hasAuditFile ||
        isFormalMeshRecord(rec) ||
        (artifactStages.includes(rec.stage) && hasArtifactCrypto(rec))
      );
      if (directFormal) seeds.add(idNode);
    }

    // O(V + E) BFS propagation over receipt-ID and creator nodes
    const visited = new Set(seeds);
    const queue = [...seeds];
    for (let head = 0; head < queue.length; head++) {
      const u = queue[head];
      const neighbors = adj.get(u);
      if (!neighbors) continue;
      for (const v of neighbors) {
        if (!visited.has(v)) {
          visited.add(v);
          queue.push(v);
        }
      }
    }

    for (const token of visited) {
      if (token.startsWith('id:')) formalIds.add(token.slice(3));
      else if (token.startsWith('c:')) formalCreators.add(token.slice(2));
    }
    return {formalIds, formalCreators};
  })();
  if (cache) cache.formalIndex = build;
  return build;
}

async function isFormalMeshContext(dir, rec, cache = null) {
  if (!rec || typeof rec !== 'object') return false;
  if (isFormalMeshRecord(rec)) return true;
  if (!dir) return false;
  if (typeof rec.id === 'string' && uuid.test(rec.id)) {
    const ownAudit = await readAuditCached(dir, rec.id, cache);
    if (hasModernAuditRecord(ownAudit)) return true;
  }
  const {formalIds, formalCreators} = await getWorkspaceFormalIndex(dir, cache);
  if (typeof rec.id === 'string' && formalIds.has(rec.id.toLowerCase())) return true;
  if (typeof rec.createdBy === 'string' && rec.createdBy) {
    const cKey = uuid.test(rec.createdBy) ? rec.createdBy.toLowerCase() : rec.createdBy;
    if (formalCreators.has(cKey)) return true;
  }
  if (typeof rec.mirroredFrom === 'string' && formalIds.has(rec.mirroredFrom.toLowerCase())) return true;
  if (typeof rec.parent === 'string' && formalIds.has(rec.parent.toLowerCase())) return true;
  if (Array.isArray(rec.parents) && rec.parents.some(p => typeof p === 'string' && formalIds.has(p.toLowerCase()))) return true;
  return false;
}

const isNonEmptyPlainObject = v => Boolean(
  v && typeof v === 'object' && !Array.isArray(v) && Object.keys(v).length > 0
);

function verifyFinalSourceBinding(finalRec, parentRec) {
  if (!finalRec || !parentRec) return {ok: false, reason: 'missing_final_source'};
  if (finalRec.partId !== undefined && finalRec.partId !== null && typeof finalRec.partId !== 'string') {
    return {ok: false, reason: 'final_source_mismatch'};
  }
  const finalPart = typeof finalRec.partId === 'string' ? finalRec.partId : '';
  const parentPart = typeof parentRec.partId === 'string' ? parentRec.partId : '';
  const hasMeshClaim = Boolean(finalRec.sha256 !== undefined || isFormalMeshRecord(finalRec));
  if (hasMeshClaim) {
    if (typeof finalRec.sha256 !== 'string' || !finalRec.sha256 || finalRec.sha256 !== parentRec.sha256) {
      return {ok: false, reason: 'final_source_mesh_mismatch'};
    }
    if (!Number.isInteger(finalRec.faces) || finalRec.faces < 1 || finalRec.faces !== parentRec.faces) {
      return {ok: false, reason: 'final_source_mesh_mismatch'};
    }
    if (finalPart !== parentPart) {
      return {ok: false, reason: 'final_source_mismatch'};
    }
    if (!isNonEmptyPlainObject(parentRec.resources) || !isNonEmptyPlainObject(finalRec.resources) ||
        !isDeepStrictEqual(finalRec.resources, parentRec.resources)) {
      return {ok: false, reason: 'final_source_resources_mismatch'};
    }
  } else {
    if (finalPart && finalPart !== parentPart) {
      return {ok: false, reason: 'final_source_mismatch'};
    }
    if (finalRec.faces !== undefined && parentRec.faces !== undefined && finalRec.faces !== parentRec.faces) {
      return {ok: false, reason: 'final_source_mesh_mismatch'};
    }
    if (finalRec.resources !== undefined &&
        (!isNonEmptyPlainObject(parentRec.resources) || !isDeepStrictEqual(finalRec.resources, parentRec.resources))) {
      return {ok: false, reason: 'final_source_resources_mismatch'};
    }
  }
  if (parentRec.stage === 'assembly') {
    if (finalRec.components !== undefined || hasMeshClaim) {
      if (!isDeepStrictEqual(finalRec.components, parentRec.components)) {
        return {ok: false, reason: 'final_source_components_mismatch'};
      }
    }
  } else if (modelStages.includes(parentRec.stage)) {
    if (parentRec.components === undefined) {
      if (finalRec.components !== undefined) {
        return {ok: false, reason: 'final_source_components_mismatch'};
      }
    } else if (finalRec.components !== undefined || hasMeshClaim) {
      if (!isDeepStrictEqual(finalRec.components, parentRec.components)) {
        return {ok: false, reason: 'final_source_components_mismatch'};
      }
    }
  }
  return {ok: true};
}

const sha256Hex = bytes => createHash('sha256').update(bytes).digest('hex');

// Verify on-disk FBX, script, texture, preview, review, and 3D evidence hashes of a mesh checkpoint
// so direct and indirect `assembly`/`final` checkpoints missing FBX or altered on disk fail closed
// across quality/Trace/CLI status/publish, while sharing per-request results via `cache` (P1-01, REG-P2-12, REG-P2-14).
async function verifyOnDiskMeshIntegrity(dir, record, cache = null) {
  if (!dir || !record || typeof record.id !== 'string' || !uuid.test(record.id)) return false;
  if (hasInvalidQualityProtocol(record)) return false;
  if (!Number.isInteger(record.faces) || record.faces < 1 || typeof record.sha256 !== 'string' || record.sha256.length !== 64) {
    return false;
  }
  let canCacheById = false;
  if (cache) {
    const diskRec = await readReceiptCached(dir, record.id, cache);
    if (diskRec && (record === diskRec || (
      record.sha256 === diskRec.sha256 &&
      record.faces === diskRec.faces &&
      record.preview === diskRec.preview &&
      record.qualityProtocol === diskRec.qualityProtocol &&
      isDeepStrictEqual(record.resources, diskRec.resources) &&
      isDeepStrictEqual(record.reviewHashes, diskRec.reviewHashes) &&
      isDeepStrictEqual(record.evidenceHashes, diskRec.evidenceHashes)
    ))) {
      canCacheById = true;
      if (cache.diskIntegrity.has(record.id)) return cache.diskIntegrity.get(record.id);
    }
  }
  const checkPromise = (async () => {
    const folder = path.join(dir, record.id);
    try {
      const fbxBytes = await fs.readFile(path.join(folder, 'model.fbx'));
      checkFBX(fbxBytes);
      if (sha256Hex(fbxBytes) !== record.sha256) return false;
      if (!isNonEmptyPlainObject(record.resources)) return false;
      const texturePaths = [];
      for (const item of await fs.readdir(folder, {recursive: true, withFileTypes: true})) {
        if (item.isFile() && /\.(png|jpe?g|tga|webp)$/i.test(item.name) &&
            (item.name.startsWith('T_') || item.parentPath.endsWith('.fbm'))) {
          if (!texturePaths.some(p => path.basename(p).toLowerCase() === item.name.toLowerCase())) {
            texturePaths.push(path.join(item.parentPath, item.name));
          }
        }
      }
      const hashes = {};
      const baseFiles = ['build.py', ...(record.preview ? ['render_front.png', 'render_iso.png'] : [])].map(p => path.join(folder, p));
      for (const file of [...baseFiles, ...texturePaths.sort()]) {
        hashes[path.basename(file)] = sha256Hex(await fs.readFile(file));
      }
      if (JSON.stringify(record.resources) !== JSON.stringify(hashes)) return false;
      for (const [name, expectedHash] of Object.entries(record.reviewHashes || {})) {
        if (!/^(?:part_review_[1-6]|local_comparison)\.png$/.test(name)) return false;
        if (sha256Hex(await fs.readFile(path.join(folder, name))) !== expectedHash) return false;
      }
      if (Object.hasOwn(record, 'evidenceHashes') || (typeof record.qualityProtocol === 'number' && record.qualityProtocol >= 2)) {
        const allowedEvidence = new Set(checkpointEvidenceNames(record.qualityProtocol));
        const recordedEvidence = record.evidenceHashes || {};
        if (typeof recordedEvidence !== 'object' || Array.isArray(recordedEvidence)) return false;
        for (const rel of Object.keys(recordedEvidence)) {
          if (!allowedEvidence.has(rel)) return false;
        }
        const actualEvidence = {};
        for (const rel of allowedEvidence) {
          try { actualEvidence[rel] = sha256Hex(await fs.readFile(path.join(folder, rel))); }
          catch (e) { if (e?.code !== 'ENOENT') return false; }
        }
        if (JSON.stringify(recordedEvidence) !== JSON.stringify(actualEvidence)) return false;
      }
      return true;
    } catch {
      return false;
    }
  })();
  if (canCacheById) cache.diskIntegrity.set(record.id, checkPromise);
  return checkPromise;
}

const priorAncestors = (set, selfId) => {
  const out = new Set(set);
  if (selfId) out.delete(selfId);
  return out;
};

// Single-part or clay builds start from an empty Blender scene and can NEVER carry `components`.
// Only a post-assembly whole-model coloring/material pass descending from a verified
// `stage === 'assembly'` checkpoint with identical `components` and complete stage order
// (`assembly -> coloring+ -> material*`) may carry `components` (REG-P1-01-A, P1-01, P1-02, P2-03).
async function verifyModelComponentsOrigin(dir, rec, settings, visited = new Set(), cache = null, {requireDisk = false} = {}) {
  if (!rec || rec.components === undefined) return {ok: true, assembly: null};
  const part = typeof rec.partId === 'string' ? rec.partId : '';
  if (!dir || rec.stage === 'clay' || part !== '' || !['coloring', 'material'].includes(rec.stage)) {
    return {ok: false, reason: 'forged_model_components'};
  }
  const prior = priorAncestors(visited, rec.id);
  if (prior.size >= MAX_LINEAGE_NODES) {
    return {ok: false, reason: 'corrupt_parent_lineage'};
  }
  let checkDisk = Boolean(requireDisk || hasMeshDiskClaim(rec));
  if (checkDisk && !await verifyOnDiskMeshIntegrity(dir, rec, cache)) {
    return {ok: false, reason: 'corrupt_post_assembly_checkpoint'};
  }
  const seen = new Set(rec.id ? [rec.id] : []);
  let cur = rec;
  while (prior.size + seen.size < MAX_LINEAGE_NODES) {
    if (typeof cur.parent !== 'string' || !uuid.test(cur.parent) || seen.has(cur.parent) || prior.has(cur.parent)) {
      return {ok: false, reason: 'forged_model_components'};
    }
    seen.add(cur.parent);
    const anc = await readReceiptCached(dir, cur.parent, cache);
    if (!anc || !extractSafeParentIds(anc).ok || hasInvalidQualityProtocol(anc)) {
      return {ok: false, reason: 'forged_model_components'};
    }
    checkDisk = Boolean(checkDisk || hasMeshDiskClaim(anc));
    if (anc.stage === 'assembly') {
      // P1-02: `material` MUST step through a verified `coloring` stage before reaching `assembly`!
      if (cur.stage !== 'coloring') {
        return {ok: false, reason: 'missing_quality_prerequisite'};
      }
      const asmCheck = validateAssemblyStructure(anc);
      if (!asmCheck.ok || !isDeepStrictEqual(rec.components, anc.components)) {
        return {ok: false, reason: 'forged_model_components'};
      }
      if (checkDisk) {
        if (!await verifyOnDiskMeshIntegrity(dir, anc, cache)) {
          return {ok: false, reason: 'corrupt_assembly_checkpoint'};
        }
        for (const comp of anc.components) {
          const compRec = await readReceiptCached(dir, comp.id, cache);
          if (!compRec || !await verifyOnDiskMeshIntegrity(dir, compRec, cache)) {
            return {ok: false, reason: 'corrupt_assembly_component'};
          }
        }
      }
      const priorVisited = priorAncestors(new Set([...prior, ...seen]), anc.id);
      const asmIssue = await qualityIssue(dir, anc, settings, priorVisited, cache, {requireDisk: checkDisk});
      if (asmIssue) {
        return {ok: false, reason: asmIssue.resolvedQuality?.vetoReasons?.[0] || 'invalid_assembly_quality_chain'};
      }
      return {ok: true, assembly: anc};
    }
    const ancPart = typeof anc.partId === 'string' ? anc.partId : '';
    if (!['coloring', 'material'].includes(anc.stage) || ancPart !== '' || !isDeepStrictEqual(rec.components, anc.components)) {
      return {ok: false, reason: 'forged_model_components'};
    }
    // Disallow backwards stage transition `coloring -> material`
    if (cur.stage === 'coloring' && anc.stage === 'material') {
      return {ok: false, reason: 'missing_quality_prerequisite'};
    }
    if (checkDisk && !await verifyOnDiskMeshIntegrity(dir, anc, cache)) {
      return {ok: false, reason: 'corrupt_post_assembly_checkpoint'};
    }
    cur = anc;
  }
  return {ok: false, reason: 'corrupt_parent_lineage'};
}

// Verify ALL upstream prerequisite stages of a model checkpoint without short-circuiting on
// the model's own sub-threshold score, including intermediate post-assembly `coloring` and
// direct/re-revised mirrored `coloring`/`material` checkpoints (REG-P2-09, P1-01, P2-01, P2-02, P2-03).
async function verifyModelUpstreamPrerequisites(dir, modelRec, settings, visited = new Set(), cache = null, {requireDisk = false} = {}) {
  if (!dir || !modelRec || !modelStages.includes(modelRec.stage)) return {ok: true};
  const prior = priorAncestors(visited, modelRec.id);
  if (prior.size >= MAX_LINEAGE_NODES) return {ok: false, reason: 'corrupt_parent_lineage'};
  let mustCheckDisk = Boolean(requireDisk || hasMeshDiskClaim(modelRec));
  const hasPostAssemblyComponents = modelRec.components !== undefined;
  const ownHasMirror = modelRec.mirroredFrom !== undefined && modelRec.mirroredFrom !== null && modelRec.mirroredFrom !== '';
  if (hasPostAssemblyComponents) {
    if (ownHasMirror) return {ok: false, reason: 'forged_model_components'};
    const origin = await verifyModelComponentsOrigin(dir, modelRec, settings, prior, cache, {requireDisk: mustCheckDisk});
    if (!origin.ok) return origin;
  }
  const stepPolicy = rec => settings || (Number.isFinite(rec?.quality?.target)
    ? modelSettings({[rec.stage + 'Threshold']: rec.quality.target})
    : modelSettings());
  if (ownHasMirror) {
    if (typeof modelRec.mirroredFrom !== 'string' || !uuid.test(modelRec.mirroredFrom) ||
        prior.has(modelRec.mirroredFrom) || modelRec.mirroredFrom === modelRec.id) {
      return {ok: false, reason: 'invalid_mirror_source'};
    }
    if (prior.size + 1 >= MAX_LINEAGE_NODES) {
      return {ok: false, reason: 'corrupt_parent_lineage'};
    }
    if (mustCheckDisk && !await verifyOnDiskMeshIntegrity(dir, modelRec, cache)) {
      return {ok: false, reason: 'corrupt_mirror_checkpoint'};
    }
    const mq = await resolveQuality(dir, modelRec, stepPolicy(modelRec), new Set(prior), cache, {requireDisk: mustCheckDisk});
    if (!mq || mq.hardVeto || mq.corruptAudit) {
      return {ok: false, reason: mq?.vetoReasons?.[0] || 'invalid_final_upstream_stage'};
    }
    const primary = await readReceiptCached(dir, modelRec.mirroredFrom, cache);
    if (!primary) return {ok: false, reason: 'missing_mirror_source'};
    if (primary.stage !== modelRec.stage ||
        typeof modelRec.partId !== 'string' || !partKey.test(modelRec.partId) ||
        typeof primary.partId !== 'string' || !partKey.test(primary.partId) ||
        primary.partId === modelRec.partId) {
      return {ok: false, reason: 'mirror_stage_or_part_mismatch'};
    }
    const checkPrimaryDisk = Boolean(mustCheckDisk || hasMeshDiskClaim(primary));
    if (checkPrimaryDisk && !await verifyOnDiskMeshIntegrity(dir, primary, cache)) {
      return {ok: false, reason: 'corrupt_mirror_source_checkpoint'};
    }
    const nextVisited = new Set(prior);
    if (modelRec.id) nextVisited.add(modelRec.id);
    return verifyModelUpstreamPrerequisites(dir, primary, settings, nextVisited, cache, {requireDisk: checkPrimaryDisk});
  }
  let index = modelStages.indexOf(modelRec.stage) - 1;
  if (index < 0) return {ok: true};
  const targetPart = typeof modelRec.partId === 'string' ? modelRec.partId : '';
  const seen = new Set(modelRec.id ? [modelRec.id] : []);
  let r = (typeof modelRec.parent === 'string' && uuid.test(modelRec.parent))
    ? await readReceiptCached(dir, modelRec.parent, cache)
    : null;
  while (index >= 0) {
    if (index === 0 && hasPostAssemblyComponents && r && r.stage === 'assembly') {
      // `verifyModelComponentsOrigin` already validated the assembly structure, cumulative depth, disk integrity, and component chains.
      return {ok: true};
    }
    const rPart = r && typeof r.partId === 'string' ? r.partId : '';
    if (!r || seen.has(r.id) || prior.has(r.id) || rPart !== targetPart) {
      return {ok: false, reason: 'missing_quality_prerequisite'};
    }
    if (prior.size + seen.size >= MAX_LINEAGE_NODES) {
      return {ok: false, reason: 'corrupt_parent_lineage'};
    }
    if (!extractSafeParentIds(r).ok || hasInvalidQualityProtocol(r)) {
      return {ok: false, reason: 'corrupt_parent_lineage'};
    }
    if (!hasPostAssemblyComponents && r.components !== undefined) {
      return {ok: false, reason: 'forged_model_components'};
    }
    if (hasPostAssemblyComponents && !isDeepStrictEqual(r.components, modelRec.components)) {
      return {ok: false, reason: 'forged_model_components'};
    }
    mustCheckDisk = Boolean(mustCheckDisk || hasMeshDiskClaim(r));
    if (dir && mustCheckDisk && !await verifyOnDiskMeshIntegrity(dir, r, cache)) {
      return {ok: false, reason: 'corrupt_upstream_checkpoint'};
    }
    seen.add(r.id);
    const rPrior = priorAncestors(new Set([...prior, ...seen]), r.id);
    const rHasMirror = r.mirroredFrom !== undefined && r.mirroredFrom !== null && r.mirroredFrom !== '';
    if (r.stage === modelStages[index] || (r.stage === modelStages[index + 1] && rHasMirror)) {
      const effCfg = stepPolicy(r);
      if (rHasMirror) {
        const mq = await resolveQuality(dir, r, effCfg, rPrior, cache, {requireDisk: mustCheckDisk});
        if (!mq?.passed || mq.hardVeto || mq.corruptAudit) {
          return {ok: false, reason: mq?.vetoReasons?.[0] || 'invalid_final_upstream_stage'};
        }
        if (typeof r.mirroredFrom !== 'string' || !uuid.test(r.mirroredFrom) ||
            prior.has(r.mirroredFrom) || seen.has(r.mirroredFrom)) {
          return {ok: false, reason: 'invalid_mirror_source'};
        }
        const primary = await readReceiptCached(dir, r.mirroredFrom, cache);
        if (!primary) return {ok: false, reason: 'missing_mirror_source'};
        const checkPrimaryDisk = Boolean(mustCheckDisk || hasMeshDiskClaim(primary));
        if (dir && checkPrimaryDisk && !await verifyOnDiskMeshIntegrity(dir, primary, cache)) {
          return {ok: false, reason: 'corrupt_mirror_source_checkpoint'};
        }
        const pIssue = await qualityIssue(dir, primary, settings, new Set([...prior, ...seen]), cache, {requireDisk: checkPrimaryDisk});
        if (pIssue) {
          return {ok: false, reason: pIssue.resolvedQuality?.vetoReasons?.[0] || 'invalid_final_upstream_stage'};
        }
        return {ok: true};
      }
      const q = await resolveQuality(dir, r, effCfg, rPrior, cache, {requireDisk: mustCheckDisk});
      if (!q?.passed || q.hardVeto || q.corruptAudit) {
        return {ok: false, reason: q?.vetoReasons?.[0] || 'invalid_final_upstream_stage'};
      }
      if (--index < 0) break;
    } else if (r.stage !== modelStages[index + 1]) {
      return {ok: false, reason: 'missing_quality_prerequisite'};
    }
    r = (typeof r.parent === 'string' && uuid.test(r.parent))
      ? await readReceiptCached(dir, r.parent, cache)
      : null;
  }
  return index < 0 ? {ok: true} : {ok: false, reason: 'missing_quality_prerequisite'};
}

function validateAssemblyStructure(assemblyRec) {
  if (!assemblyRec || assemblyRec.stage !== 'assembly') {
    return {ok: false, reason: 'invalid_assembly_components'};
  }
  if (!extractSafeParentIds(assemblyRec).ok) {
    return {ok: false, reason: 'corrupt_parent_lineage'};
  }
  if (!Array.isArray(assemblyRec.components) || !assemblyRec.components.length || assemblyRec.components.length > 64) {
    return {ok: false, reason: 'invalid_assembly_components'};
  }
  const byPartId = new Map();
  const seenIds = new Set();
  for (const comp of assemblyRec.components) {
    if (!comp || typeof comp !== 'object' || Array.isArray(comp) ||
        typeof comp.id !== 'string' || !uuid.test(comp.id) || seenIds.has(comp.id) ||
        typeof comp.partId !== 'string' || !partKey.test(comp.partId) || byPartId.has(comp.partId)) {
      return {ok: false, reason: 'invalid_assembly_components'};
    }
    seenIds.add(comp.id);
    byPartId.set(comp.partId, comp.id);
  }
  return {ok: true, byPartId};
}

export async function resolveQuality(dir, asset, settings, seen = new Set(), cache = null, {requireDisk = false} = {}) {
  if (!asset) return null;
  const activeCache = cache || createQualityCache();
  const failClosed = reason => {
    const cfg = settings ? modelSettings(settings) : modelSettings();
    const stage = modelStages.includes(asset.stage) ? asset.stage : 'clay';
    return {
      stage,
      target: cfg[stage + 'Threshold'],
      qualitySource: 'corrupt_record',
      scriptScore: Number.isFinite(asset.score) ? asset.score : null,
      postDemotionScore: null,
      scoringBase: null,
      agentScore: null,
      rubric: null,
      weakest: null,
      fusedScore: null,
      effectiveScore: null,
      waiverEligible: false,
      waiverApplied: false,
      passed: false,
      hardVeto: true,
      corruptAudit: true,
      vetoReasons: [reason],
    };
  };
  if (dir && typeof asset.id === 'string' && uuid.test(asset.id) && await isRolledBackCheckpoint(dir, asset.id)) {
    return failClosed('rolled_back_checkpoint');
  }
  if (asset.id && seen.has(asset.id)) {
    return {...failClosed('cyclic_quality_lineage'), qualitySource: 'corrupt_cycle', scriptScore: null};
  }
  if (seen.size >= MAX_LINEAGE_NODES) {
    return failClosed('corrupt_parent_lineage');
  }
  let resolvedCacheKey = '';
  if (seen.size === 0 && dir && typeof asset.id === 'string' && uuid.test(asset.id)) {
    const diskRec = await readReceiptCached(dir, asset.id, activeCache);
    if (diskRec && (asset === diskRec || isDeepStrictEqual(asset, diskRec))) {
      resolvedCacheKey = `${asset.id}::${settingsCacheKey(settings)}::${requireDisk ? 1 : 0}`;
      if (activeCache.resolved.has(resolvedCacheKey)) {
        return activeCache.resolved.get(resolvedCacheKey);
      }
    }
  }
  const finish = val => {
    if (resolvedCacheKey && val?.qualitySource !== 'corrupt_cycle') {
      activeCache.resolved.set(resolvedCacheKey, Promise.resolve(val));
    }
    return val;
  };
  if (asset.id) seen.add(asset.id);

  if (hasInvalidQualityProtocol(asset)) return finish(failClosed('corrupt_quality_protocol'));
  const ownParentsCheck = extractSafeParentIds(asset);
  if (!ownParentsCheck.ok) return finish(failClosed('corrupt_parent_lineage'));

  if (asset.stage === 'final') {
    if (typeof asset.parent !== 'string' || !uuid.test(asset.parent)) {
      return finish(failClosed('invalid_final_parent'));
    }
    const finalDisk = Boolean(requireDisk || hasMeshDiskClaim(asset) || await isFormalMeshContext(dir, asset, activeCache));
    if (dir && finalDisk && !await verifyOnDiskMeshIntegrity(dir, asset, activeCache)) {
      return finish(failClosed('corrupt_final_checkpoint'));
    }
    const parent = await readReceiptCached(dir, asset.parent, activeCache);
    if (!parent) return finish(failClosed('missing_final_source'));
    if (!extractSafeParentIds(parent).ok || hasInvalidQualityProtocol(parent)) {
      return finish(failClosed('corrupt_parent_lineage'));
    }
    if (![...modelStages, 'assembly'].includes(parent.stage)) {
      return finish(failClosed('invalid_final_source'));
    }
    const binding = verifyFinalSourceBinding(asset, parent);
    if (!binding.ok) return finish(failClosed(binding.reason));
    const parentDisk = Boolean(finalDisk || hasMeshDiskClaim(parent));
    if (dir && parentDisk && !await verifyOnDiskMeshIntegrity(dir, parent, activeCache)) {
      return finish(failClosed('corrupt_final_source_checkpoint'));
    }
    const effSettings = settings || (modelStages.includes(parent.stage) && Number.isFinite(parent.quality?.target)
      ? {[parent.stage + 'Threshold']: parent.quality.target}
      : undefined);
    if (modelStages.includes(parent.stage) && dir) {
      const prereq = await verifyModelUpstreamPrerequisites(dir, parent, settings, new Set(seen), activeCache, {requireDisk: parentDisk});
      if (!prereq.ok) return finish(failClosed(prereq.reason || 'invalid_final_upstream_stage'));
    }
    return finish(await resolveQuality(dir, parent, effSettings, seen, activeCache, {requireDisk: parentDisk}));
  }
  if (asset.stage === 'assembly') {
    const asmCheck = validateAssemblyStructure(asset);
    if (!asmCheck.ok) return finish(failClosed(asmCheck.reason));
    const asmDisk = Boolean(requireDisk || hasMeshDiskClaim(asset) || await isFormalMeshContext(dir, asset, activeCache));
    if (dir && asmDisk && !await verifyOnDiskMeshIntegrity(dir, asset, activeCache)) {
      return finish(failClosed('corrupt_assembly_checkpoint'));
    }
    const priorSeen = new Set(seen);
    if (asset.id) priorSeen.delete(asset.id);
    const asmIssue = await qualityIssue(dir, asset, settings, priorSeen, activeCache, {requireDisk: asmDisk});
    if (asmIssue) {
      const reason = asmIssue.resolvedQuality?.vetoReasons?.[0] || 'invalid_assembly_quality_chain';
      return finish(failClosed(reason));
    }
    return finish(null);
  }
  if (!modelStages.includes(asset.stage)) return finish(null);

  const hasMirrorField = asset.mirroredFrom !== undefined && asset.mirroredFrom !== null && asset.mirroredFrom !== '';
  const modelDisk = Boolean(requireDisk || await isFormalMeshContext(dir, asset, activeCache));
  if (dir && modelDisk && !await verifyOnDiskMeshIntegrity(dir, asset, activeCache)) {
    if (hasMirrorField) {
      return finish({
        ...failClosed('corrupt_mirror_checkpoint'),
        qualitySource: 'inherited_mirror',
        mirroredFrom: typeof asset.mirroredFrom === 'string' ? asset.mirroredFrom : '',
      });
    }
    return finish(failClosed('corrupt_model_checkpoint'));
  }

  if (asset.components !== undefined) {
    const compPrereq = await verifyModelUpstreamPrerequisites(dir, asset, settings, new Set(seen), activeCache, {
      requireDisk: Boolean(modelDisk || hasMeshDiskClaim(asset)),
    });
    if (!compPrereq.ok) return finish(failClosed(compPrereq.reason || 'forged_model_components'));
  }

  if (hasMirrorField) {
    const failMirror = reason => finish({
      ...failClosed(reason),
      qualitySource: 'inherited_mirror',
      mirroredFrom: typeof asset.mirroredFrom === 'string' ? asset.mirroredFrom : '',
    });
    if (typeof asset.mirroredFrom !== 'string' || !uuid.test(asset.mirroredFrom)) {
      return failMirror('invalid_mirror_source');
    }
    if (typeof asset.partId !== 'string' || !partKey.test(asset.partId)) {
      return failMirror('mirror_requires_part_id');
    }
    const ownFlat = Boolean(asset.flatExtrusionVeto || asset.quality?.flatExtrusionVeto);
    const primary = await readReceiptCached(dir, asset.mirroredFrom, activeCache);
    if (!primary) return failMirror('missing_mirror_source');
    if (!extractSafeParentIds(primary).ok || hasInvalidQualityProtocol(primary)) {
      return failMirror('corrupt_parent_lineage');
    }
    if (primary.stage !== asset.stage || !modelStages.includes(primary.stage) ||
        typeof primary.partId !== 'string' || !partKey.test(primary.partId) || primary.partId === asset.partId) {
      return failMirror('mirror_stage_or_part_mismatch');
    }
    const primaryAuditHint = dir ? await readAuditCached(dir, primary.id, activeCache) : null;
    const hasModernAudit = Boolean(
      primaryAuditHint && !primaryAuditHint.corruptAudit && (
        Object.hasOwn(primaryAuditHint, 'proofVerified') ||
        Object.hasOwn(primaryAuditHint, 'rubric') ||
        Object.hasOwn(primaryAuditHint, 'qualitySource')
      )
    );
    const modernMirrorLineage = Boolean(isModernQualityRecord(asset) || isModernQualityRecord(primary) || hasModernAudit);
    const primaryDisk = Boolean(modelDisk || modernMirrorLineage || await isFormalMeshContext(dir, primary, activeCache));
    if (dir && primaryDisk) {
      if (!await verifyOnDiskMeshIntegrity(dir, asset, activeCache)) {
        return failMirror('corrupt_mirror_checkpoint');
      }
      if (!await verifyOnDiskMeshIntegrity(dir, primary, activeCache)) {
        return failMirror('corrupt_mirror_source_checkpoint');
      }
    }
    // Resolve target & primary BOM lineages SEPARATELY (excluding mirroredFrom link) so cross-BOM同名 theft
    // and broken/missing/cyclic ancestor chains fail closed!
    const targetLineage = await findSingleLineageBom(dir, asset, {excludeId: asset.mirroredFrom, requireSigned: modernMirrorLineage, cache: activeCache});
    const primaryLineage = await findSingleLineageBom(dir, primary, {requireSigned: modernMirrorLineage, cache: activeCache});
    if (!targetLineage.ok || !primaryLineage.ok) return failMirror('corrupt_parent_lineage');
    let targetBom = targetLineage.bom;
    let primaryBom = primaryLineage.bom;
    const targetHasExplicitParents = extractSafeParentIds(asset, {excludeId: asset.mirroredFrom}).ids.length > 0;
    const primaryHasExplicitParents = extractSafeParentIds(primary).ids.length > 0;
    if (dir && (!targetBom || !primaryBom)) {
      if (!targetBom && !targetHasExplicitParents && typeof asset.createdBy === 'string' && asset.createdBy) {
        const fb = await findCreatedByWorkspaceBom(dir, asset.createdBy, {requireSigned: modernMirrorLineage, cache: activeCache});
        if (!fb.ok) return failMirror('corrupt_bom_lineage');
        targetBom = fb.bom;
      }
      if (!primaryBom && !primaryHasExplicitParents && typeof primary.createdBy === 'string' && primary.createdBy) {
        const fb = await findCreatedByWorkspaceBom(dir, primary.createdBy, {requireSigned: modernMirrorLineage, cache: activeCache});
        if (!fb.ok) return failMirror('corrupt_bom_lineage');
        primaryBom = fb.bom;
      }
    }
    if (Boolean(targetBom) !== Boolean(primaryBom) || (targetBom && primaryBom && targetBom.id !== primaryBom.id)) {
      return failMirror('mirror_cross_bom_lineage');
    }
    const bom = targetBom || primaryBom;
    if (bom) {
      if (!Array.isArray(bom.parts)) return failMirror('corrupt_bom_lineage');
      const mirrorMeta = bom.parts.find(p => p && p.id === asset.partId);
      if (!mirrorMeta || mirrorMeta.mirrorOf !== primary.partId) {
        return failMirror('mirror_bom_mismatch');
      }
    }
    const pq = await resolveQuality(dir, primary, settings, seen, activeCache, {requireDisk: primaryDisk});
    if (!pq) return failMirror('invalid_mirror_source');
    const own=dir?await readAuditCached(dir,asset.id,activeCache):null;
    if (own?.corruptAudit) return failMirror('corrupt_audit_record');
    if (own?.snapshotDigest) {
      const ownQuality=evaluateQuality(asset,own,settings);
      return finish({...ownQuality,mirroredFrom:asset.mirroredFrom,
        passed:pq.passed && ownQuality.passed && !own.hardVeto,
        hardVeto:pq.hardVeto || own.hardVeto || ownQuality.hardVeto});
    }
    const coloringVeto = pq.coloringVeto || asset.coloringVeto === true || asset.quality?.coloringVeto === true;
    const hardVeto = pq.hardVeto || ownFlat || coloringVeto;
    const rawOwn = Object.hasOwn(asset, 'scriptScore') ? asset.scriptScore : asset.score;
    const passed = pq.passed && !hardVeto && Number.isFinite(rawOwn ?? pq.effectiveScore);
    return finish({
      ...pq,
      qualitySource: 'inherited_mirror',
      mirroredFrom: asset.mirroredFrom,
      hardVeto,
      coloringVeto,
      flatExtrusionVeto: pq.flatExtrusionVeto || ownFlat,
      passed,
    });
  }

  const audit = dir ? await readAuditCached(dir, asset.id, activeCache) : null;
  if (dir && asset.components === undefined && modelStages.indexOf(asset.stage) > 0 && (modelDisk || Boolean(audit))) {
    const prereq = await verifyModelUpstreamPrerequisites(dir, asset, settings, new Set(seen), activeCache, {requireDisk: modelDisk});
    if (!prereq.ok) return finish(failClosed(prereq.reason || 'missing_quality_prerequisite'));
  }
  const projectedState = (dir && typeof asset?.id === 'string' && uuid.test(asset.id))
    ? await syncAuditAgainstCommittedGateIfStale(dir, asset, audit, settings)
    : {assetForEval: asset, auditForEval: audit};
  return finish(evaluateQuality(projectedState.assetForEval, projectedState.auditForEval, settings));
}

const GATE_ORTHO_VIEWS = new Set(['front', 'back', 'left', 'right', 'top', 'bottom', 'side']);
const GATE_ALL_VIEW_NAMES = new Set([...GATE_ORTHO_VIEWS, 'iso']);
const GATE_GEOMETRY_STATES = new Set(['trusted', 'advisory', 'rejected', 'held_out']);
const GATE_PROJECTION_STATES = new Set(['trusted', 'advisory', 'rejected', 'held_out']);
export const LOOSE_GATE_KEY_RE = /^loose-[0-9a-f]{16}$/i;
export const GATE_RECONCILE_VERSION = 2;

export function isValidViewGateKey(key) {
  return typeof key === 'string' && (uuid.test(key) || LOOSE_GATE_KEY_RE.test(key));
}

export async function computeViewGateKey(viewId, orthoEntries) {
  if (viewId && typeof viewId === 'string' && uuid.test(viewId)) return viewId;
  const contentFingerprints = await Promise.all((orthoEntries || []).map(async ([k, p]) => {
    try {
      return [k, createHash('sha256').update(await fs.readFile(p)).digest('hex')];
    } catch {
      return [k, String(p)];
    }
  }));
  const digest = createHash('sha256').update(JSON.stringify(contentFingerprints)).digest('hex');
  return `loose-${digest.slice(0, 16)}`;
}

export function assetDeclaresExplicitGateProvenance(asset) {
  return Boolean(
    asset && typeof asset === 'object' && (
      (Object.hasOwn(asset, 'gateKey') && asset.gateKey !== undefined && asset.gateKey !== null && asset.gateKey !== '') ||
      (Object.hasOwn(asset, 'viewGateKey') && asset.viewGateKey !== undefined && asset.viewGateKey !== null && asset.viewGateKey !== '')
    )
  );
}

export function hasExplicitGateBoundAuditMetadata(audit) {
  return Boolean(
    audit && (
      audit.gateBound === true ||
      audit.gateRevision != null ||
      audit.gateTrustedHash != null ||
      audit.committedTrustedViews != null ||
      audit.gateReconcileVersion != null ||
      Object.hasOwn(audit, 'reconciledScriptScore')
    )
  );
}

const IMMUTABLE_RECEIPT_BINDING_KEYS = [
  'id',
  'stage',
  'partId',
  'partName',
  'createdBy',
  'parent',
  'parents',
  'components',
  'viewId',
  'gateKey',
  'viewGateKey',
  'mirroredFrom',
  'mirrorAxis',
  'faces',
  'score',
  'scriptScore',
  'quality',
  'qualityProtocol',
  'auditRequired',
  'flatExtrusionVeto',
  'referenceHullVeto',
  'coloringVeto',
  'coloringVetoReasons',
  'coloringV2Metrics',
  'preview',
  'sha256',
  'fingerprint',
  'resources',
  'reviewHashes',
  'evidenceHashes',
  'inspectionId',
  'sourceHash',
];

export function hasIdenticalCheckpointReceiptBinding(checkedCp, baselineCp, rawCheckedReceipt = null, rawBaselineReceipt = null) {
  if (!checkedCp || !baselineCp || typeof checkedCp !== 'object' || typeof baselineCp !== 'object') {
    return false;
  }
  if (rawCheckedReceipt !== null && rawBaselineReceipt !== null) {
    if (!isDeepStrictEqual(rawCheckedReceipt, rawBaselineReceipt)) return false;
  }
  for (const key of IMMUTABLE_RECEIPT_BINDING_KEYS) {
    const hasA = Object.hasOwn(checkedCp, key) && checkedCp[key] !== undefined;
    const hasB = Object.hasOwn(baselineCp, key) && baselineCp[key] !== undefined;
    if (hasA !== hasB) return false;
    if (hasA && !isDeepStrictEqual(checkedCp[key], baselineCp[key])) return false;
  }
  return true;
}

function computePythonGateTrustedHash(rows) {
  return createHash('sha256').update(JSON.stringify(rows)).digest('hex');
}

const RETRYABLE_GATE_FS_CODES = new Set(['EIO', 'EBUSY', 'EPERM', 'EAGAIN']);

export async function computeGateTrustedHashAndDigestsFromDisk(gDir, gObj, {propagateRetryableIo = false} = {}) {
  if (!gObj?.views || typeof gObj.views !== 'object' || Array.isArray(gObj.views)) return null;
  const sortedEntries = Object.entries(gObj.views).sort(([a], [b]) => (a < b ? -1 : (a > b ? 1 : 0)));
  const sortedViewNames = sortedEntries.map(([k]) => k);
  const alignedDigests = new Map();
  for (const [vName, vInfo] of sortedEntries) {
    if (typeof vInfo?.aligned_path !== 'string' || !vInfo.aligned_path) return null;
    const alignedFile = path.isAbsolute(vInfo.aligned_path) ? vInfo.aligned_path : path.join(gDir, vInfo.aligned_path);
    let ast;
    try {
      ast = await fs.lstat(alignedFile);
    } catch (statErr) {
      if (propagateRetryableIo && RETRYABLE_GATE_FS_CODES.has(statErr?.code)) throw statErr;
      return null;
    }
    if (!ast || !ast.isFile() || ast.isSymbolicLink()) return null;
    let abuf;
    try {
      abuf = await fs.readFile(alignedFile);
    } catch (readErr) {
      if (propagateRetryableIo && RETRYABLE_GATE_FS_CODES.has(readErr?.code)) throw readErr;
      return null;
    }
    if (!abuf) return null;
    alignedDigests.set(vName, createHash('sha256').update(abuf).digest('hex'));
  }
  const currentRows = sortedEntries.map(([vName, vInfo]) => [
    vName, vInfo.geometry, vInfo.projection, alignedDigests.get(vName),
  ]);
  return {
    sortedEntries,
    sortedViewNames,
    alignedDigests,
    computedTrustedHash: computePythonGateTrustedHash(currentRows),
  };
}

function searchGateStateCombinationsForHash(sortedViewNames, stateChoicesByView, alignedDigests, targetHash) {
  let combinationsChecked = 0;
  const maxCombinations = 16384;
  const rows = new Array(sortedViewNames.length);
  const dfs = idx => {
    if (combinationsChecked >= maxCombinations) return false;
    if (idx === sortedViewNames.length) {
      combinationsChecked++;
      return computePythonGateTrustedHash(rows) === targetHash;
    }
    const vName = sortedViewNames[idx];
    const digest = alignedDigests.get(vName);
    const choices = stateChoicesByView.get(vName) || [];
    for (const [geomState, projState] of choices) {
      rows[idx] = [vName, geomState, projState, digest];
      if (dfs(idx + 1)) return true;
      if (combinationsChecked >= maxCombinations) return false;
    }
    return false;
  };
  return dfs(0);
}

const ALLOWED_DIAG_GATE_BINDING_KEYS = new Set([
  'gate_revision',
  'trusted_hash',
  'rulers_frame_hash',
  'aligned_hashes',
]);

function doesLiveAlignedSetDeriveHistoricalHash(liveHashInfo, targetHash, diagObj = null) {
  if (!liveHashInfo || !Array.isArray(liveHashInfo.sortedEntries) || !liveHashInfo.alignedDigests) {
    return false;
  }
  const {sortedEntries, sortedViewNames, alignedDigests} = liveHashInfo;
  const primarySet = new Set(
    (Array.isArray(diagObj?.details) ? diagObj.details : [])
      .map(d => d?.view)
      .filter(v => typeof v === 'string' && GATE_ORTHO_VIEWS.has(v))
  );
  const advisorySet = new Set(
    (Array.isArray(diagObj?.advisory_details) ? diagObj.advisory_details : [])
      .map(d => d?.view)
      .filter(v => typeof v === 'string' && GATE_ORTHO_VIEWS.has(v))
  );
  for (const v of [...primarySet, ...advisorySet]) {
    if (!alignedDigests.has(v)) return false;
  }
  const canonicalChoices = new Map();
  const extendedChoices = new Map();
  const hasDiagConstraint = Boolean(diagObj && (primarySet.size > 0 || advisorySet.size > 0));
  for (const [vName] of sortedEntries) {
    if (vName === 'iso') {
      canonicalChoices.set(vName, [['held_out', 'rejected']]);
      extendedChoices.set(vName, [['held_out', 'rejected']]);
    } else if (hasDiagConstraint && primarySet.has(vName)) {
      canonicalChoices.set(vName, [['trusted', 'trusted']]);
      extendedChoices.set(vName, [['trusted', 'trusted'], ['trusted', 'rejected'], ['trusted', 'advisory']]);
    } else if (hasDiagConstraint && advisorySet.has(vName)) {
      canonicalChoices.set(vName, [['advisory', 'rejected'], ['rejected', 'rejected']]);
      extendedChoices.set(vName, [
        ['advisory', 'rejected'], ['rejected', 'rejected'], ['advisory', 'trusted'], ['advisory', 'advisory'],
      ]);
    } else {
      canonicalChoices.set(vName, [['trusted', 'trusted'], ['advisory', 'rejected'], ['rejected', 'rejected']]);
      extendedChoices.set(vName, [
        ['trusted', 'trusted'], ['advisory', 'rejected'], ['rejected', 'rejected'],
        ['trusted', 'rejected'], ['advisory', 'trusted'], ['advisory', 'advisory'],
      ]);
    }
  }
  if (searchGateStateCombinationsForHash(sortedViewNames, canonicalChoices, alignedDigests, targetHash)) {
    return true;
  }
  return searchGateStateCombinationsForHash(sortedViewNames, extendedChoices, alignedDigests, targetHash);
}

export function validateDiagnosticsGateBindingStructure(diag, {requireCompleteCurrentGate = false} = {}) {
  if (diag === null || diag === undefined) {
    if (requireCompleteCurrentGate) {
      return {ok: false, reason: 'missing_current_diagnostics'};
    }
    return {
      ok: true,
      hasGateBinding: false,
      gateRevision: null,
      gateTrustedHash: null,
      rulersFrameHash: null,
      alignedHashes: null,
    };
  }
  if (typeof diag !== 'object' || Array.isArray(diag)) {
    return {ok: false, reason: 'invalid_diagnostics_object'};
  }
  if (!Object.hasOwn(diag, 'gate_binding')) {
    if (requireCompleteCurrentGate) {
      return {ok: false, reason: 'missing_current_diagnostics_gate_binding'};
    }
    return {
      ok: true,
      hasGateBinding: false,
      gateRevision: null,
      gateTrustedHash: null,
      rulersFrameHash: null,
      alignedHashes: null,
    };
  }
  if (diag.gate_binding === null || diag.gate_binding === undefined) {
    return {ok: false, reason: 'null_diagnostics_gate_binding'};
  }
  const gb = diag.gate_binding;
  if (typeof gb !== 'object' || Array.isArray(gb)) {
    return {ok: false, reason: 'invalid_diagnostics_gate_binding'};
  }
  for (const k of Object.keys(gb)) {
    if (!ALLOWED_DIAG_GATE_BINDING_KEYS.has(k)) {
      return {ok: false, reason: 'unknown_diagnostics_gate_binding_field'};
    }
  }
  let rev = null;
  if (Object.hasOwn(gb, 'gate_revision') && gb.gate_revision !== undefined && gb.gate_revision !== null) {
    if (!Number.isInteger(gb.gate_revision) || gb.gate_revision < 1) {
      return {ok: false, reason: 'invalid_diagnostics_gate_revision'};
    }
    rev = gb.gate_revision;
  }
  let hash = null;
  if (Object.hasOwn(gb, 'trusted_hash') && gb.trusted_hash !== undefined && gb.trusted_hash !== null) {
    if (typeof gb.trusted_hash !== 'string' || !/^[a-f0-9]{64}$/i.test(gb.trusted_hash)) {
      return {ok: false, reason: 'invalid_diagnostics_trusted_hash'};
    }
    hash = gb.trusted_hash.toLowerCase();
  }
  let rulersHash = null;
  if (Object.hasOwn(gb, 'rulers_frame_hash') && gb.rulers_frame_hash !== undefined && gb.rulers_frame_hash !== null) {
    if (typeof gb.rulers_frame_hash !== 'string' || !/^[a-f0-9]{64}$/i.test(gb.rulers_frame_hash)) {
      return {ok: false, reason: 'invalid_diagnostics_rulers_frame_hash'};
    }
    rulersHash = gb.rulers_frame_hash.toLowerCase();
  }
  let alignedHashes = null;
  if (Object.hasOwn(gb, 'aligned_hashes') && gb.aligned_hashes !== undefined && gb.aligned_hashes !== null) {
    if (typeof gb.aligned_hashes !== 'object' || Array.isArray(gb.aligned_hashes)) {
      return {ok: false, reason: 'invalid_diagnostics_aligned_hashes'};
    }
    const entries = Object.entries(gb.aligned_hashes);
    if (!entries.length) {
      return {ok: false, reason: 'empty_diagnostics_aligned_hashes'};
    }
    alignedHashes = {};
    for (const [vk, vh] of entries) {
      if (!GATE_ALL_VIEW_NAMES.has(vk) || typeof vh !== 'string' || !/^[a-f0-9]{64}$/i.test(vh)) {
        return {ok: false, reason: 'invalid_diagnostics_aligned_hash_entry'};
      }
      alignedHashes[vk] = vh.toLowerCase();
    }
  }
  if (rev === null && hash === null && rulersHash === null) {
    return {ok: false, reason: 'empty_diagnostics_gate_binding'};
  }
  if ((rev !== null) !== (hash !== null)) {
    return {ok: false, reason: 'incomplete_diagnostics_gate_binding'};
  }
  if (requireCompleteCurrentGate && (rev === null || hash === null)) {
    return {ok: false, reason: 'incomplete_current_diagnostics_gate_binding'};
  }
  return {
    ok: true,
    hasGateBinding: true,
    gateRevision: rev,
    gateTrustedHash: hash,
    rulersFrameHash: rulersHash,
    alignedHashes,
  };
}

export function verifyGateProvenanceMonotonicity(
  gateSchema,
  {asset = null, diag = null, audit = null, liveHashInfo = null} = {}
) {
  if (!gateSchema || !gateSchema.ok) {
    return {ok: false, reason: 'invalid_gate_schema'};
  }
  const liveRev = (Number.isInteger(gateSchema.gateRevision) && gateSchema.gateRevision >= 1)
    ? gateSchema.gateRevision
    : null;
  const liveHash = (typeof gateSchema.gateTrustedHash === 'string' && /^[a-f0-9]{64}$/i.test(gateSchema.gateTrustedHash))
    ? gateSchema.gateTrustedHash.toLowerCase()
    : null;
  const isCurrentFormatGate = liveRev !== null || liveHash !== null;
  const declaresCurrentGateProvenance = assetDeclaresExplicitGateProvenance(asset);

  let auditRev = null;
  let auditHash = null;
  if (audit !== null && audit !== undefined) {
    if (typeof audit !== 'object' || Array.isArray(audit)) {
      return {ok: false, reason: 'invalid_audit_object'};
    }
    if (Object.hasOwn(audit, 'gateRevision') && audit.gateRevision !== undefined && audit.gateRevision !== null) {
      if (!Number.isInteger(audit.gateRevision) || audit.gateRevision < 1) {
        return {ok: false, reason: 'invalid_audit_gate_revision'};
      }
      auditRev = audit.gateRevision;
    }
    if (Object.hasOwn(audit, 'gateTrustedHash') && audit.gateTrustedHash !== undefined && audit.gateTrustedHash !== null) {
      if (typeof audit.gateTrustedHash !== 'string' || !/^[a-f0-9]{64}$/i.test(audit.gateTrustedHash)) {
        return {ok: false, reason: 'invalid_audit_gate_trusted_hash'};
      }
      auditHash = audit.gateTrustedHash.toLowerCase();
    }
    if (isCurrentFormatGate && ((auditRev !== null) !== (auditHash !== null))) {
      return {ok: false, reason: 'incomplete_current_audit_gate_binding'};
    }
  }

  // Checkpoints explicitly declaring current-format `gateKey` / `viewGateKey` ALWAYS require
  // non-null `diagnostics.json` with complete `gate_binding`, regardless of whether historical `audit` exists (`Round 61 P1-01`)!
  const diagBind = validateDiagnosticsGateBindingStructure(diag, {
    requireCompleteCurrentGate: isCurrentFormatGate && declaresCurrentGateProvenance,
  });
  if (!diagBind.ok) return {ok: false, reason: diagBind.reason};
  if (isCurrentFormatGate && diagBind.hasGateBinding &&
      (diagBind.gateRevision === null || diagBind.gateTrustedHash === null)) {
    return {ok: false, reason: 'incomplete_current_diagnostics_gate_binding'};
  }

  if (liveHashInfo?.alignedDigests && diagBind.alignedHashes) {
    for (const tv of (gateSchema.committedTrustedViews || [])) {
      const liveDigest = liveHashInfo.alignedDigests.get(tv);
      const recDigest = diagBind.alignedHashes[tv];
      if (!liveDigest || !recDigest || liveDigest !== recDigest) {
        return {ok: false, reason: 'trusted_aligned_image_changed_since_diagnostics'};
      }
    }
  }

  const checkAgainstRecorded = (recRev, recHash, sourceName, diagConstraint) => {
    if (recRev !== null) {
      if (liveRev === null || liveRev < recRev) {
        return {ok: false, reason: `gate_revision_regressed_below_${sourceName}`};
      }
      if (liveRev === recRev && recHash !== null && (liveHash === null || liveHash !== recHash)) {
        return {ok: false, reason: `contradictory_gate_hash_at_${sourceName}_revision`};
      }
      // When `liveRev > recRev` (`Round 61 P1-02`), verify that the live aligned reference PNGs
      // still match the exact content used at `recRev` (only trust states may have evolved, never reference pixels)!
      if (liveRev > recRev && recHash !== null && liveHashInfo && liveHash !== recHash) {
        const verifiedByPerViewHashes = Boolean(
          sourceName === 'diagnostics' &&
          diagBind.alignedHashes &&
          (gateSchema.committedTrustedViews || []).every(tv => (
            Boolean(diagBind.alignedHashes[tv]) &&
            liveHashInfo.alignedDigests.get(tv) === diagBind.alignedHashes[tv]
          ))
        );
        if (!verifiedByPerViewHashes &&
            !doesLiveAlignedSetDeriveHistoricalHash(liveHashInfo, recHash, diagConstraint)) {
          return {ok: false, reason: `aligned_reference_modified_across_${sourceName}_gate_evolution`};
        }
      }
    } else if (recHash !== null && liveHash === null) {
      return {ok: false, reason: `missing_live_gate_hash_for_${sourceName}`};
    }
    return {ok: true};
  };

  const diagCheck = checkAgainstRecorded(
    diagBind.gateRevision,
    diagBind.gateTrustedHash,
    'diagnostics',
    diag
  );
  if (!diagCheck.ok) return diagCheck;

  const auditCheck = checkAgainstRecorded(
    auditRev,
    auditHash,
    'audit',
    null
  );
  if (!auditCheck.ok) return auditCheck;

  return {ok: true};
}

async function evaluateLegacyLooseGateProvenance(gDir, gObj, {diagObj = null, audit = null, propagateRetryableIo = false} = {}) {
  const schema = validateCommittedGateSchema(gObj);
  if (!schema.ok) return 'indeterminate';
  const curRev = schema.gateRevision;
  const curHash = typeof schema.gateTrustedHash === 'string' ? schema.gateTrustedHash.toLowerCase() : '';
  if (!curHash) return 'indeterminate';

  // ALWAYS recompute and verify the gate's current `trusted_hash` from its live view states and aligned
  // reference PNGs FIRST; unreadable/corrupt aligned images are indeterminate, NEVER a clean mismatch (`Round 57 P1-02`)!
  const diskHashInfo = await computeGateTrustedHashAndDigestsFromDisk(gDir, gObj, {propagateRetryableIo});
  if (!diskHashInfo || diskHashInfo.computedTrustedHash !== curHash) {
    return 'indeterminate';
  }
  const {sortedEntries, sortedViewNames, alignedDigests} = diskHashInfo;

  const buildHash = (typeof diagObj?.gate_binding?.trusted_hash === 'string' &&
    /^[a-f0-9]{64}$/i.test(diagObj.gate_binding.trusted_hash))
    ? diagObj.gate_binding.trusted_hash.toLowerCase()
    : '';
  const buildRev = (Number.isInteger(diagObj?.gate_binding?.gate_revision) && diagObj.gate_binding.gate_revision >= 1)
    ? diagObj.gate_binding.gate_revision
    : null;
  const auditHash = (typeof audit?.gateTrustedHash === 'string' && /^[a-f0-9]{64}$/i.test(audit.gateTrustedHash))
    ? audit.gateTrustedHash.toLowerCase()
    : '';
  const auditRev = (Number.isInteger(audit?.gateRevision) && audit.gateRevision >= 1)
    ? audit.gateRevision
    : null;

  if (!buildHash && !auditHash) return 'indeterminate';
  if (!verifyGateProvenanceMonotonicity(schema, {diag: diagObj, audit}).ok) return 'mismatch';

  const buildExact = Boolean(buildHash && curHash === buildHash && (buildRev === null || curRev === buildRev));
  const auditExact = Boolean(auditHash && curHash === auditHash && (auditRev === null || curRev === auditRev));
  if ((!buildHash || buildExact) && (!auditHash || auditExact)) {
    return 'match';
  }

  const primarySet = new Set(
    (Array.isArray(diagObj?.details) ? diagObj.details : [])
      .map(d => d?.view)
      .filter(v => typeof v === 'string' && GATE_ORTHO_VIEWS.has(v))
  );
  const advisorySet = new Set(
    (Array.isArray(diagObj?.advisory_details) ? diagObj.advisory_details : [])
      .map(d => d?.view)
      .filter(v => typeof v === 'string' && GATE_ORTHO_VIEWS.has(v))
  );
  for (const v of [...primarySet, ...advisorySet]) {
    if (!alignedDigests.has(v)) return 'mismatch';
  }

  const matchesTargetByAlignedLineage = (targetHash, targetRev, constrainToBuildDiag) => {
    if (!targetHash) return true;
    if (curHash === targetHash) return targetRev === null || curRev >= targetRev;
    if (targetRev !== null && (curRev === null || curRev <= targetRev)) return false;

    const canonicalChoices = new Map();
    const extendedChoices = new Map();
    const hasDiagConstraint = constrainToBuildDiag && (primarySet.size > 0 || advisorySet.size > 0);
    for (const [vName] of sortedEntries) {
      if (vName === 'iso') {
        canonicalChoices.set(vName, [['held_out', 'rejected']]);
        extendedChoices.set(vName, [['held_out', 'rejected']]);
      } else if (hasDiagConstraint && primarySet.has(vName)) {
        canonicalChoices.set(vName, [['trusted', 'trusted']]);
        extendedChoices.set(vName, [['trusted', 'trusted'], ['trusted', 'rejected'], ['trusted', 'advisory']]);
      } else if (hasDiagConstraint && advisorySet.has(vName)) {
        canonicalChoices.set(vName, [['advisory', 'rejected'], ['rejected', 'rejected']]);
        extendedChoices.set(vName, [
          ['advisory', 'rejected'], ['rejected', 'rejected'], ['advisory', 'trusted'], ['advisory', 'advisory'],
        ]);
      } else {
        canonicalChoices.set(vName, [['trusted', 'trusted'], ['advisory', 'rejected'], ['rejected', 'rejected']]);
        extendedChoices.set(vName, [
          ['trusted', 'trusted'], ['advisory', 'rejected'], ['rejected', 'rejected'],
          ['trusted', 'rejected'], ['advisory', 'trusted'], ['advisory', 'advisory'],
        ]);
      }
    }
    if (searchGateStateCombinationsForHash(sortedViewNames, canonicalChoices, alignedDigests, targetHash)) {
      return true;
    }
    return searchGateStateCombinationsForHash(sortedViewNames, extendedChoices, alignedDigests, targetHash);
  };

  if (!matchesTargetByAlignedLineage(buildHash, buildRev, true)) return 'mismatch';
  if (!matchesTargetByAlignedLineage(auditHash, auditRev, false)) return 'mismatch';
  return 'match';
}

async function inspectLegacyLooseGateCandidateWithRetry(gDir, {diagObj = null, audit = null} = {}) {
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      const gSt = await fs.lstat(gDir);
      if (!gSt.isDirectory() || gSt.isSymbolicLink()) return 'indeterminate';
      const gf = path.join(gDir, 'view_gate.json');
      let gfst;
      try {
        gfst = await fs.lstat(gf);
      } catch (fe) {
        if (fe?.code === 'ENOENT') return 'absent';
        throw fe;
      }
      if (!gfst.isFile() || gfst.isSymbolicLink()) return 'indeterminate';
      const raw = await fs.readFile(gf, 'utf8');
      let gObj;
      try {
        gObj = parseJsonWithBom(raw);
      } catch {
        return 'indeterminate';
      }
      return await evaluateLegacyLooseGateProvenance(gDir, gObj, {
        diagObj,
        audit,
        propagateRetryableIo: true,
      });
    } catch (err) {
      if (err?.code === 'ENOENT') return 'absent';
      if (attempt < 2 && RETRYABLE_GATE_FS_CODES.has(err?.code)) {
        await new Promise(resolve => setTimeout(resolve, 8 * (attempt + 1)));
        continue;
      }
      return 'indeterminate';
    }
  }
  return 'indeterminate';
}

export async function resolveCheckpointGateKey(dir, asset, {parsedDiag = undefined, audit = null} = {}) {
  if (!asset || typeof asset !== 'object') return {gateKey: null, invalid: false};
  if (asset.viewId !== undefined && asset.viewId !== null && asset.viewId !== '') {
    if (typeof asset.viewId !== 'string' || !uuid.test(asset.viewId)) {
      return {gateKey: null, invalid: true};
    }
  }
  const explicitKey = asset.gateKey ?? asset.viewGateKey;
  if (explicitKey !== undefined && explicitKey !== null && explicitKey !== '') {
    if (!isValidViewGateKey(explicitKey)) {
      return {gateKey: null, invalid: true};
    }
    if (asset.viewId && uuid.test(asset.viewId) && explicitKey !== asset.viewId) {
      return {gateKey: null, invalid: true};
    }
    return {gateKey: explicitKey, invalid: false};
  }
  if (asset.viewId && typeof asset.viewId === 'string' && uuid.test(asset.viewId)) {
    return {gateKey: asset.viewId, invalid: false};
  }
  if (!dir || asset.partId) {
    return {gateKey: null, invalid: false};
  }

  // Establish legacy loose-reference gate identity strictly from trustworthy checkpoint provenance
  // (`diagnostics.json` `gate_binding` / `audit` hash provenance), NEVER blindly accepting a gate computed
  // from mutable reference files or a sole unrelated `loose-*` directory (`Round 55 P1-01`)!
  const expectedDiagHash = asset.evidenceHashes && Object.hasOwn(asset.evidenceHashes, 'diagnostics.json')
    ? String(asset.evidenceHashes['diagnostics.json'] || '')
    : '';
  let diagObj = parsedDiag;
  let diagReadChecked = parsedDiag !== undefined;
  if (diagObj === undefined && typeof asset.id === 'string' && uuid.test(asset.id)) {
    const diagFile = path.join(dir, asset.id, 'diagnostics.json');
    try {
      const dst = await fs.lstat(diagFile);
      if (!dst.isFile() || dst.isSymbolicLink()) {
        return {gateKey: null, invalid: true};
      }
      const db = await fs.readFile(diagFile);
      if (expectedDiagHash && createHash('sha256').update(db).digest('hex') !== expectedDiagHash) {
        return {gateKey: null, invalid: true};
      }
      diagObj = parseJsonWithBom(db);
      diagReadChecked = true;
    } catch (de) {
      if (de?.code === 'ENOENT' && !expectedDiagHash) {
        diagObj = null;
        diagReadChecked = true;
      } else {
        return {gateKey: null, invalid: true};
      }
    }
  }

  if (diagObj !== undefined && diagObj !== null && !validateDiagnosticsGateBindingStructure(diagObj).ok) {
    return {gateKey: null, invalid: true};
  }

  const boundEvidence = hasCheckpointGateBinding(diagObj) || hasExplicitGateBoundAuditMetadata(audit);
  if (!boundEvidence) {
    return {
      gateKey: null,
      invalid: false,
      parsedDiag: diagReadChecked ? diagObj : undefined,
    };
  }

  let gateNames = null;
  for (let rdAttempt = 0; rdAttempt < 3; rdAttempt++) {
    try {
      gateNames = await fs.readdir(path.join(dir, 'view-gates'));
      break;
    } catch (re) {
      if (re?.code === 'ENOENT') {
        gateNames = [];
        break;
      }
      if (rdAttempt < 2 && RETRYABLE_GATE_FS_CODES.has(re?.code)) {
        await new Promise(resolve => setTimeout(resolve, 8 * (rdAttempt + 1)));
        continue;
      }
      return {gateKey: null, invalid: true};
    }
  }
  if (!Array.isArray(gateNames)) {
    return {gateKey: null, invalid: true};
  }

  const verifiedMatches = [];
  let hasIndeterminateCandidate = false;
  for (const gName of gateNames) {
    if (!LOOSE_GATE_KEY_RE.test(gName)) continue;
    const gDir = path.join(dir, 'view-gates', gName);
    const verdict = await inspectLegacyLooseGateCandidateWithRetry(gDir, {diagObj, audit});
    if (verdict === 'match') {
      verifiedMatches.push(gName);
    } else if (verdict === 'indeterminate') {
      hasIndeterminateCandidate = true;
    }
  }

  if (!hasIndeterminateCandidate && verifiedMatches.length === 1) {
    return {
      gateKey: verifiedMatches[0],
      invalid: false,
      parsedDiag: diagReadChecked ? diagObj : undefined,
    };
  }

  // Reject BOTH zero matches AND multiple ambiguous legacy matches without consulting mutable reference files (`Round 56 P1-01`)!
  return {
    gateKey: null,
    invalid: true,
    parsedDiag: diagReadChecked ? diagObj : undefined,
  };
}

export function hasCheckpointGateBinding(diag) {
  if (!diag || typeof diag !== 'object' || Array.isArray(diag)) return false;
  return Object.hasOwn(diag, 'gate_binding');
}

// Strict complete gate schema validation (`Round 53 P1-07` & `Round 54 P1-04`):
// Require complete `views` records and bidirectional consistency between `trusted_geometry_views` /
// `trusted_projection_views` and per-view `geometry` / `projection` states!
export function validateCommittedGateSchema(gate) {
  if (!gate || typeof gate !== 'object' || Array.isArray(gate)) {
    return {ok: false, reason: 'invalid_gate_object'};
  }
  if (Object.hasOwn(gate, 'algo_version')) {
    if (!Number.isInteger(gate.algo_version) || gate.algo_version < 1) {
      return {ok: false, reason: 'invalid_algo_version'};
    }
  }
  if (Object.hasOwn(gate, 'gate_revision')) {
    if (!Number.isInteger(gate.gate_revision) || gate.gate_revision < 1) {
      return {ok: false, reason: 'invalid_gate_revision'};
    }
  }
  if (Object.hasOwn(gate, 'trusted_hash')) {
    if (typeof gate.trusted_hash !== 'string' || !/^[a-f0-9]{64}$/i.test(gate.trusted_hash)) {
      return {ok: false, reason: 'invalid_trusted_hash'};
    }
  }
  if (!Array.isArray(gate.trusted_geometry_views)) {
    return {ok: false, reason: 'missing_trusted_geometry_views'};
  }
  const seenTrustedGeom = new Set();
  for (const v of gate.trusted_geometry_views) {
    if (typeof v !== 'string' || !GATE_ORTHO_VIEWS.has(v) || seenTrustedGeom.has(v)) {
      return {ok: false, reason: 'invalid_trusted_geometry_view_entry'};
    }
    seenTrustedGeom.add(v);
  }
  if (!Object.hasOwn(gate, 'views') || !gate.views || typeof gate.views !== 'object' || Array.isArray(gate.views)) {
    return {ok: false, reason: 'missing_or_invalid_gate_views_map'};
  }
  const isCurrentFormatGate = Boolean(
    (Object.hasOwn(gate, 'algo_version') && gate.algo_version >= 2) ||
    Object.hasOwn(gate, 'gate_revision') ||
    Object.hasOwn(gate, 'trusted_hash') ||
    Object.hasOwn(gate, 'trusted_projection_views')
  );
  if (Object.hasOwn(gate, 'algo_version') && gate.algo_version >= 2) {
    if (!Object.hasOwn(gate, 'gate_revision') || !Object.hasOwn(gate, 'trusted_hash')) {
      return {ok: false, reason: 'missing_current_gate_revision_or_hash'};
    }
  }
  let anyViewDeclaresProjection = false;
  for (const [vName, vInfo] of Object.entries(gate.views)) {
    if (!GATE_ALL_VIEW_NAMES.has(vName) || !vInfo || typeof vInfo !== 'object' || Array.isArray(vInfo)) {
      return {ok: false, reason: 'invalid_gate_view_record'};
    }
    if (!Object.hasOwn(vInfo, 'geometry') || !GATE_GEOMETRY_STATES.has(vInfo.geometry)) {
      return {ok: false, reason: 'invalid_gate_view_geometry_state'};
    }
    if (Object.hasOwn(vInfo, 'projection')) {
      anyViewDeclaresProjection = true;
      if (!GATE_PROJECTION_STATES.has(vInfo.projection)) {
        return {ok: false, reason: 'invalid_gate_view_projection_state'};
      }
    }
    if (vName === 'iso') {
      if (vInfo.geometry === 'trusted') {
        return {ok: false, reason: 'iso_cannot_be_trusted_geometry'};
      }
      if (vInfo.projection === 'trusted') {
        return {ok: false, reason: 'iso_cannot_be_trusted_projection'};
      }
    }
    if (vName !== 'iso' && vInfo.geometry === 'trusted' && !seenTrustedGeom.has(vName)) {
      return {ok: false, reason: 'trusted_view_missing_from_trusted_geometry_views'};
    }
    if (seenTrustedGeom.has(vName) && vInfo.geometry !== 'trusted') {
      return {ok: false, reason: 'trusted_geometry_view_not_marked_trusted'};
    }
  }
  for (const v of seenTrustedGeom) {
    if (!Object.hasOwn(gate.views, v)) {
      return {ok: false, reason: 'trusted_geometry_view_absent_from_views'};
    }
  }
  const requiresProjectionConsistency = isCurrentFormatGate || anyViewDeclaresProjection;
  if (requiresProjectionConsistency) {
    if (!Object.hasOwn(gate, 'trusted_projection_views') || !Array.isArray(gate.trusted_projection_views)) {
      return {ok: false, reason: 'missing_or_invalid_trusted_projection_views'};
    }
    const seenProj = new Set();
    for (const v of gate.trusted_projection_views) {
      if (typeof v !== 'string' || !GATE_ORTHO_VIEWS.has(v) || seenProj.has(v)) {
        return {ok: false, reason: 'invalid_trusted_projection_view_entry'};
      }
      seenProj.add(v);
      if (!Object.hasOwn(gate.views, v)) {
        return {ok: false, reason: 'trusted_projection_view_absent_from_views'};
      }
      if (!Object.hasOwn(gate.views[v], 'projection') || gate.views[v].projection !== 'trusted') {
        return {ok: false, reason: 'trusted_projection_view_not_marked_trusted'};
      }
    }
    for (const [vName, vInfo] of Object.entries(gate.views)) {
      if (!Object.hasOwn(vInfo, 'projection') || !GATE_PROJECTION_STATES.has(vInfo.projection)) {
        return {ok: false, reason: 'missing_gate_view_projection_state'};
      }
      if (vName !== 'iso' && vInfo.projection === 'trusted' && !seenProj.has(vName)) {
        return {ok: false, reason: 'trusted_view_missing_from_trusted_projection_views'};
      }
    }
  }
  return {
    ok: true,
    gateRevision: Object.hasOwn(gate, 'gate_revision') ? gate.gate_revision : null,
    gateTrustedHash: Object.hasOwn(gate, 'trusted_hash') ? gate.trusted_hash : null,
    committedTrustedViews: [...gate.trusted_geometry_views],
  };
}

export function collectAllDiagnosticDetails(diag) {
  const byView = new Map();
  for (const list of [diag?.details, diag?.advisory_details]) {
    if (!Array.isArray(list)) continue;
    for (const d of list) {
      if (d && typeof d.view === 'string' && !byView.has(d.view)) {
        byView.set(d.view, d);
      }
    }
  }
  return [...byView.values()];
}

export function extractUsableViewStageScore(entry, stage) {
  if (!entry || typeof entry !== 'object') return null;
  const raw = (stage === 'clay' && typeof entry.clay_gate_pct === 'number' && Number.isFinite(entry.clay_gate_pct))
    ? entry.clay_gate_pct
    : (stage === 'clay' ? entry?.metrics?.strict_overall_pct : entry?.metrics?.overall_pct);
  return (typeof raw === 'number' && Number.isFinite(raw) && raw >= 0 && raw <= 100) ? raw : null;
}

export function hasUsableDiagnosticScores(diag, stage) {
  const details = collectAllDiagnosticDetails(diag);
  return details.some(d => extractUsableViewStageScore(d, stage) !== null);
}

// Require usable numeric scoring evidence for EVERY required trusted view (`Round 52 P1-06`);
// return `null` when any required trusted view is absent or lacks finite scoring metrics!
export function projectDiagnosticsToTrustedSet(diag, stage, trustedViewsOrSet, {includeAdvisory = true} = {}) {
  const requiredViews = [...new Set(
    [...(trustedViewsOrSet || [])].filter(v => typeof v === 'string' && GATE_ORTHO_VIEWS.has(v))
  )];
  if (!requiredViews.length) return null;
  const sourceDetails = includeAdvisory ? collectAllDiagnosticDetails(diag) : (Array.isArray(diag?.details) ? diag.details : []);
  if (!sourceDetails.length) return null;
  const byView = new Map();
  for (const d of sourceDetails) {
    if (d && typeof d.view === 'string' && !byView.has(d.view)) byView.set(d.view, d);
  }
  const kept = [];
  const vals = [];
  for (const reqView of requiredViews) {
    const entry = byView.get(reqView);
    const vScore = extractUsableViewStageScore(entry, stage);
    if (vScore === null) return null;
    kept.push(entry);
    vals.push(vScore);
  }
  const flatExtrusionVeto = stage === 'clay'
    ? kept.some(d => d.flat_extrusion_veto === true)
    : Boolean(diag?.flat_extrusion_veto);
  let postDemotionScore = Math.round((vals.reduce((a, b) => a + b, 0) / vals.length) * 10) / 10;
  if (diag?.reference_hull_veto === true) postDemotionScore = Math.min(45, postDemotionScore);
  else if (flatExtrusionVeto) postDemotionScore = Math.min(62, postDemotionScore);
  const fits = kept.map(d => d?.geometry_fit_pct).filter(Number.isFinite);
  const s3d = kept.map(d => d?.true_3d_structure_pct).filter(Number.isFinite);
  const claySubscores = stage === 'clay' && (fits.length || s3d.length)
    ? {
        ...(fits.length ? {geometryFitPct: Math.round((fits.reduce((a, b) => a + b, 0) / fits.length) * 10) / 10} : {}),
        ...(s3d.length ? {true3dStructurePct: Math.round((s3d.reduce((a, b) => a + b, 0) / s3d.length) * 10) / 10} : {}),
      }
    : null;
  const finiteMetric = (val, {pct = false, nonNeg = false} = {}) => {
    if (typeof val !== 'number' || !Number.isFinite(val)) return null;
    if (pct && (val < 0 || val > 100)) return null;
    if (nonNeg && val < 0) return null;
    return val;
  };
  const numVals = (key, opts) => kept
    .map(d => finiteMetric(d?.[key] ?? d?.metrics?.[key], opts))
    .filter(v => v !== null);
  const meanOf = (key, opts) => {
    const arr = numVals(key, opts);
    return arr.length ? Math.round((arr.reduce((a, b) => a + b, 0) / arr.length) * 1e6) / 1e6 : null;
  };
  const nKept = kept.length;
  const sil6Vals = numVals('sil_match_6px_pct', {pct: true});
  const completeSil6 = nKept > 0 && sil6Vals.length === nKept;
  const sil6 = completeSil6
    ? Math.round((sil6Vals.reduce((a, b) => a + b, 0) / nKept) * 1e6) / 1e6
    : meanOf('sil_match_6px_pct', {pct: true});
  let waiverEvidence;
  if (stage === 'clay') {
    const sil3Vals = numVals('sil_match_3px_pct', {pct: true});
    const hdVals = numVals('hd95_px', {nonNeg: true});
    const s3dPctVals = numVals('true_3d_structure_pct', {pct: true});
    const completeClay = Boolean(
      completeSil6 &&
      sil3Vals.length === nKept &&
      hdVals.length === nKept &&
      s3dPctVals.length === nKept
    );
    const sil3 = (nKept > 0 && sil3Vals.length === nKept)
      ? Math.round((sil3Vals.reduce((a, b) => a + b, 0) / nKept) * 1e6) / 1e6
      : null;
    const hd = (nKept > 0 && hdVals.length === nKept) ? Math.max(...hdVals) : null;
    const structure = (nKept > 0 && s3dPctVals.length === nKept)
      ? Math.round((s3dPctVals.reduce((a, b) => a + b, 0) / nKept) * 1e6) / 1e6
      : null;
    const weakest = (nKept > 0 && s3dPctVals.length === nKept) ? Math.min(...s3dPctVals) : null;
    waiverEvidence = {
      mean_sil_match_6px_pct: sil6,
      mean_sil_match_3px_pct: sil3,
      max_hd95_px: hd,
      mean_geometry_fit_pct: meanOf('geometry_fit_pct', {pct: true}),
      mean_true_3d_structure_pct: structure,
      min_true_3d_structure_pct: weakest,
      minor_projection_mismatch: Boolean(
        !flatExtrusionVeto && completeClay && sil6 != null && sil3 != null && hd != null && sil6 >= 92.5 &&
        (sil6 - sil3 >= 1.0 || sil3 >= 93.0) && hd <= 18.0 &&
        structure != null && weakest != null && structure >= 82.0 && weakest >= 75.0
      ),
    };
  } else {
    const coreVals = numVals('core_delta_e', {nonNeg: true});
    const completeColor = Boolean(completeSil6 && coreVals.length === nKept);
    const core = (nKept > 0 && coreVals.length === nKept)
      ? Math.round((coreVals.reduce((a, b) => a + b, 0) / nKept) * 1e6) / 1e6
      : null;
    const stable = Boolean(completeColor && core != null && core <= 10.5);
    waiverEvidence = {
      mean_sil_match_6px_pct: sil6,
      mean_core_delta_e: core,
      mean_delta_e: meanOf('mean_delta_e', {nonNeg: true}),
      interior_color_stable: stable,
      minor_projection_mismatch: Boolean(completeColor && sil6 != null && sil6 >= 92.0 && stable),
    };
  }
  return {
    postDemotionScore,
    ...(diag?.coloring_veto === true ? {coloringVeto: true} : {}),
    flatExtrusionVeto,
    claySubscores,
    waiverEvidence,
    evaluatedViews: kept.map(d => d.view),
  };
}

// Unified gate-to-audit reconciliation shared by initial `agent-studio-workers` audit AND
// subsequent `resolveQuality` re-evaluation (`Round 52 P1-04`, `P1-05`, `P1-06`, `Round 53 P1-06`/`P1-07`)!
export function reconcileAuditRecordWithCommittedGate({
  asset, baseAudit, diag, gate, newlyCommittedDemotions = [], preserveBaselineCheck = null,
}) {
  const schemaCheck = validateCommittedGateSchema(gate);
  if (!schemaCheck.ok) {
    return {
      audit: {id: asset.id, corruptAudit: true},
      demotedViews: [],
      projected: null,
      committedTrusted: [],
    };
  }
  const gateRev = schemaCheck.gateRevision;
  const gateHash = schemaCheck.gateTrustedHash;
  const committedTrusted = schemaCheck.committedTrustedViews;
  const trustedSet = new Set(committedTrusted);
  const allDetails = collectAllDiagnosticDetails(diag);
  const hasDiagEvidence = Boolean(diag && (Array.isArray(diag.details) || Array.isArray(diag.advisory_details)));
  const primaryViews = (Array.isArray(diag?.details) ? diag.details : [])
    .map(d => d?.view)
    .filter(v => typeof v === 'string' && GATE_ORTHO_VIEWS.has(v));

  const mergedDemoted = new Map();
  for (const item of (Array.isArray(newlyCommittedDemotions) ? newlyCommittedDemotions : [])) {
    if (item && typeof item.view === 'string' && GATE_ORTHO_VIEWS.has(item.view) && !trustedSet.has(item.view)) {
      mergedDemoted.set(item.view, item);
    }
  }
  for (const prev of (Array.isArray(baseAudit?.demotedViews) ? baseAudit.demotedViews : [])) {
    const v = typeof prev === 'string' ? prev : prev?.view;
    if (typeof v === 'string' && GATE_ORTHO_VIEWS.has(v) && !trustedSet.has(v) && !mergedDemoted.has(v)) {
      mergedDemoted.set(v, typeof prev === 'object' ? prev : {view: v, reason: 'gate_demoted'});
    }
  }
  for (const d of allDetails) {
    const v = d?.view;
    if (typeof v === 'string' && GATE_ORTHO_VIEWS.has(v) && !trustedSet.has(v) && !mergedDemoted.has(v)) {
      if (primaryViews.includes(v)) {
        const reason = typeof gate?.views?.[v]?.reason === 'string' && gate.views[v].reason ? gate.views[v].reason : 'gate_demoted';
        mergedDemoted.set(v, {view: v, reason});
      }
    }
  }
  const demotedViews = [...mergedDemoted.values()];
  const primaryMatchesTrusted = hasDiagEvidence &&
    primaryViews.length === committedTrusted.length &&
    committedTrusted.every(v => primaryViews.includes(v)) &&
    primaryViews.every(v => trustedSet.has(v)) &&
    committedTrusted.every(v => extractUsableViewStageScore(allDetails.find(d => d.view === v), asset.stage) !== null);
  const hadPriorGateOverride = Boolean(
    (Array.isArray(baseAudit?.demotedViews) && baseAudit.demotedViews.length > 0) ||
    Object.hasOwn(baseAudit || {}, 'reconciledScriptScore')
  );

  const nextAudit = {...(baseAudit || {id: asset.id})};
  if (baseAudit?.qualityProtocol !== undefined && baseAudit.qualityProtocol !== (asset.qualityProtocol ?? 2)) {
    nextAudit.corruptAudit = true;
  }
  if (asset.qualityProtocol != null) nextAudit.qualityProtocol = asset.qualityProtocol;
  if (diag?.coloring_veto === true || preserveBaselineCheck?.coloringVeto ||
      asset.coloringVeto === true || asset.quality?.coloringVeto === true) nextAudit.coloringVeto = true;
  delete nextAudit.vetoReasons;
  if (preserveBaselineCheck?.rubricVeto) nextAudit.rubricVeto = true;
  if (preserveBaselineCheck?.majorDefectVeto) nextAudit.majorDefectVeto = true;
  if (preserveBaselineCheck?.shapeVeto) nextAudit.shapeVeto = true;
  if (preserveBaselineCheck?.referenceHullVeto) nextAudit.referenceHullVeto = true;

  let projected = null;
  if (demotedViews.length > 0) {
    delete nextAudit.reconciledScriptScore;
    projected = hasDiagEvidence ? projectDiagnosticsToTrustedSet(diag, asset.stage, committedTrusted, {includeAdvisory: true}) : null;
    nextAudit.demotedViews = demotedViews;
    nextAudit.postDemotionScore = projected?.postDemotionScore ?? null;
    nextAudit.flatExtrusionVeto = projected
      ? projected.flatExtrusionVeto
      : Boolean(asset.flatExtrusionVeto || asset.quality?.flatExtrusionVeto || nextAudit.flatExtrusionVeto);
    nextAudit.waiverEvidence = projected ? projected.waiverEvidence : {minor_projection_mismatch: false};
    nextAudit.evaluatedViews = projected ? projected.evaluatedViews : [];
    if (projected?.claySubscores) nextAudit.claySubscores = projected.claySubscores;
    else delete nextAudit.claySubscores;
  } else if (hasDiagEvidence && (!primaryMatchesTrusted || hadPriorGateOverride)) {
    delete nextAudit.demotedViews;
    delete nextAudit.postDemotionScore;
    delete nextAudit.demotionVeto;
    projected = projectDiagnosticsToTrustedSet(diag, asset.stage, committedTrusted, {includeAdvisory: true});
    nextAudit.reconciledScriptScore = projected ? projected.postDemotionScore : null;
    nextAudit.flatExtrusionVeto = projected
      ? projected.flatExtrusionVeto
      : Boolean(asset.flatExtrusionVeto || asset.quality?.flatExtrusionVeto);
    nextAudit.waiverEvidence = projected ? projected.waiverEvidence : {minor_projection_mismatch: false};
    nextAudit.evaluatedViews = projected ? projected.evaluatedViews : [];
    if (projected?.claySubscores) nextAudit.claySubscores = projected.claySubscores;
    else delete nextAudit.claySubscores;
  } else if (hasDiagEvidence && primaryMatchesTrusted) {
    projected = projectDiagnosticsToTrustedSet(diag, asset.stage, committedTrusted, {includeAdvisory: true});
    nextAudit.evaluatedViews = projected ? projected.evaluatedViews : [...committedTrusted];
    nextAudit.flatExtrusionVeto = projected
      ? projected.flatExtrusionVeto
      : Boolean(asset.flatExtrusionVeto || asset.quality?.flatExtrusionVeto);
    nextAudit.waiverEvidence = projected ? projected.waiverEvidence : {minor_projection_mismatch: false};
    if (projected?.claySubscores) nextAudit.claySubscores = projected.claySubscores;
    else delete nextAudit.claySubscores;
  }

  if (gateRev) nextAudit.gateRevision = gateRev;
  if (gateHash) nextAudit.gateTrustedHash = gateHash;
  nextAudit.gateBound = true;
  nextAudit.committedTrustedViews = committedTrusted;
  if (hasDiagEvidence) nextAudit.gateReconcileVersion = GATE_RECONCILE_VERSION;
  return {audit: nextAudit, demotedViews, projected, committedTrusted};
}

async function syncAuditAgainstCommittedGateIfStale(dir, asset, audit, settings) {
  // Validate the original persisted audit FIRST (`Round 51 P1-05`) so malformed/tampered fields
  // ALWAYS fail closed and can NEVER be sanitized into a passing record!
  const baselineCheck = evaluateQuality(asset, audit, settings);
  if (baselineCheck?.corruptAudit === true) {
    return {assetForEval: asset, auditForEval: {id: asset.id, corruptAudit: true}};
  }
  const hasGateBoundAudit = hasExplicitGateBoundAuditMetadata(audit);
  const expectedDiagHash = asset.evidenceHashes && Object.hasOwn(asset.evidenceHashes, 'diagnostics.json')
    ? String(asset.evidenceHashes['diagnostics.json'] || '')
    : '';
  const diagPath = path.join(dir, asset.id, 'diagnostics.json');
  const failClosedGate = () => ({assetForEval: asset, auditForEval: {id: asset.id, corruptAudit: true}});

  const checkDiagnosticsWhenGateAbsent = async (preParsedDiag = undefined) => {
    if (hasGateBoundAudit || assetDeclaresExplicitGateProvenance(asset)) return failClosedGate();
    if (preParsedDiag !== undefined) {
      if (!validateDiagnosticsGateBindingStructure(preParsedDiag).ok || hasCheckpointGateBinding(preParsedDiag)) {
        return failClosedGate();
      }
      return {assetForEval: asset, auditForEval: audit};
    }
    try {
      const dst = await fs.lstat(diagPath);
      if (!dst.isFile() || dst.isSymbolicLink()) return failClosedGate();
      const db = await fs.readFile(diagPath);
      if (expectedDiagHash && createHash('sha256').update(db).digest('hex') !== expectedDiagHash) {
        return failClosedGate();
      }
      const parsedD = parseJsonWithBom(db);
      if (!validateDiagnosticsGateBindingStructure(parsedD).ok || hasCheckpointGateBinding(parsedD)) {
        return failClosedGate();
      }
    } catch (de) {
      if (de?.code !== 'ENOENT' || expectedDiagHash) return failClosedGate();
    }
    return {assetForEval: asset, auditForEval: audit};
  };

  const resolvedGate = await resolveCheckpointGateKey(dir, asset, {audit});
  if (resolvedGate.invalid) {
    return failClosedGate();
  }
  if (!resolvedGate.gateKey) {
    return checkDiagnosticsWhenGateAbsent(resolvedGate.parsedDiag);
  }

  const gatePath = path.join(dir, 'view-gates', resolvedGate.gateKey, 'view_gate.json');
  let gate;
  try {
    const st = await fs.lstat(gatePath);
    if (!st.isFile() || st.isSymbolicLink()) return failClosedGate();
    gate = parseJsonWithBom(await fs.readFile(gatePath, 'utf8'));
  } catch (gateErr) {
    if (gateErr?.code === 'ENOENT') {
      return checkDiagnosticsWhenGateAbsent(resolvedGate.parsedDiag);
    }
    return failClosedGate();
  }

  // Validate the COMPLETE gate schema BEFORE shortcut evaluation or projection (`Round 53 P1-07`)!
  const gateSchema = validateCommittedGateSchema(gate);
  if (!gateSchema.ok) {
    return failClosedGate();
  }
  const gateRev = gateSchema.gateRevision;
  const gateHash = gateSchema.gateTrustedHash;
  const committedTrusted = gateSchema.committedTrustedViews;
  const gateDirPath = path.dirname(gatePath);

  // Unconditionally recompute and verify every declared live `trusted_hash` (`Round 57 P1-01`),
  // regardless of whether the gate revision evolved past historical audit/diagnostic metadata!
  let liveHashCheck = null;
  if (gateHash !== null) {
    liveHashCheck = await computeGateTrustedHashAndDigestsFromDisk(gateDirPath, gate);
    if (!liveHashCheck || liveHashCheck.computedTrustedHash !== gateHash.toLowerCase()) {
      return failClosedGate();
    }
  }

  // Validate `diagnostics.json` (when present or expected) and enforce monotonic gate revision / hash /
  // aligned-image continuity against BOTH `diagnostics.json` and `audit` (`Round 58 P1-04` & `Round 61 P1-01`/`P1-02`)!
  let diag = resolvedGate.parsedDiag;
  if (diag === undefined) {
    let diagBytes = null;
    try {
      const dst = await fs.lstat(diagPath);
      if (!dst.isFile() || dst.isSymbolicLink()) return failClosedGate();
      diagBytes = await fs.readFile(diagPath);
    } catch (diagErr) {
      if (diagErr?.code === 'ENOENT' && !expectedDiagHash) {
        diag = null;
      } else {
        return failClosedGate();
      }
    }
    if (diagBytes !== null) {
      if (expectedDiagHash && createHash('sha256').update(diagBytes).digest('hex') !== expectedDiagHash) {
        return failClosedGate();
      }
      try {
        diag = parseJsonWithBom(diagBytes);
      } catch {
        return failClosedGate();
      }
      if (!diag || typeof diag !== 'object' || Array.isArray(diag)) {
        return failClosedGate();
      }
    }
  }

  if (!verifyGateProvenanceMonotonicity(gateSchema, {asset, diag, audit, liveHashInfo: liveHashCheck}).ok) {
    return failClosedGate();
  }

  if (diag === null) {
    if (!hasGateBoundAudit && !expectedDiagHash) {
      return {assetForEval: asset, auditForEval: audit};
    }
    return failClosedGate();
  }
  if (!Array.isArray(diag.details) && !Array.isArray(diag.advisory_details)) {
    return failClosedGate();
  }

  const reconciled = reconcileAuditRecordWithCommittedGate({
    asset,
    baseAudit: audit,
    diag,
    gate,
    preserveBaselineCheck: baselineCheck,
  });

  // Re-verify derived scoring, veto, subscore, and waiver fields against `diagnostics.json` whenever an audit
  // claims to already match the active `(gateRevision, gateTrustedHash, committedTrustedViews)` (`Round 61 P1-03`):
  // corrupted/tampered derived fields (e.g. `postDemotionScore: 99` when diagnostics yields `60`) MUST fail closed!
  if (
    audit &&
    audit.gateReconcileVersion === GATE_RECONCILE_VERSION &&
    gateRev !== null && audit.gateRevision === gateRev &&
    gateHash !== null && audit.gateTrustedHash === gateHash &&
    Array.isArray(audit.committedTrustedViews) && isDeepStrictEqual(audit.committedTrustedViews, committedTrusted) &&
    Array.isArray(audit.evaluatedViews) && isDeepStrictEqual(audit.evaluatedViews, committedTrusted)
  ) {
    const exp = reconciled.audit;
    const auditHasDemotions = Array.isArray(audit.demotedViews) && audit.demotedViews.length > 0;
    const expHasDemotions = Array.isArray(exp.demotedViews) && exp.demotedViews.length > 0;
    const expHasRecScore = Object.hasOwn(exp, 'reconciledScriptScore');
    const audHasRecScore = Object.hasOwn(audit, 'reconciledScriptScore');
    const derivedMatches = Boolean(
      !exp.corruptAudit &&
      auditHasDemotions === expHasDemotions &&
      (!expHasDemotions || audit.postDemotionScore === exp.postDemotionScore) &&
      audHasRecScore === expHasRecScore &&
      (!expHasRecScore || audit.reconciledScriptScore === exp.reconciledScriptScore) &&
      Boolean(audit.coloringVeto) === Boolean(exp.coloringVeto) &&
      (audit.flatExtrusionVeto === undefined || Boolean(audit.flatExtrusionVeto) === Boolean(exp.flatExtrusionVeto)) &&
      isDeepStrictEqual(audit.evaluatedViews ?? null, exp.evaluatedViews ?? null) &&
      (audit.claySubscores === undefined || isDeepStrictEqual(audit.claySubscores ?? null, exp.claySubscores ?? null)) &&
      (audit.waiverEvidence === undefined ||
        Boolean(audit.waiverEvidence?.minor_projection_mismatch) === Boolean(exp.waiverEvidence?.minor_projection_mismatch))
    );
    if (!derivedMatches) {
      return failClosedGate();
    }
    return {assetForEval: asset, auditForEval: exp};
  }

  return {assetForEval: asset, auditForEval: reconciled.audit};
}

// Strict total preference ordering shared by BOTH RepairTracker and stageBudget:
//   tier 3: passed && !hardVeto
//   tier 2: !passed && !hardVeto && finite effectiveScore
//   tier 1: hardVeto && finite effectiveScore
//   tier 0: unscored / non-finite
export function qualityRank(qOrAsset) {
  if (!qOrAsset) return {tier: -1, effective: -Infinity, fused: -Infinity, script: -Infinity};
  const q = qOrAsset.qualitySource ? qOrAsset : (qOrAsset.resolvedQuality || null);
  const rawScore = Object.hasOwn(qOrAsset, 'scriptScore') ? qOrAsset.scriptScore : qOrAsset.score;
  // P2-02: when resolvedQuality explicitly has effectiveScore === null (e.g. empty post-demotion views),
  // NEVER fall back to pre-demotion rawScore; keep effective === null (Tier 0).
  const effective = q
    ? (Number.isFinite(q.effectiveScore) ? q.effectiveScore : null)
    : (Object.hasOwn(qOrAsset, 'effectiveScore')
        ? (Number.isFinite(qOrAsset.effectiveScore) ? qOrAsset.effectiveScore : null)
        : (Number.isFinite(rawScore) ? rawScore : null));
  const fused = q
    ? (Number.isFinite(q.fusedScore) ? q.fusedScore : (effective ?? -Infinity))
    : (effective ?? -Infinity);
  const script = q
    ? (Number.isFinite(q.scoringBase) ? q.scoringBase : -Infinity)
    : (Number.isFinite(rawScore) ? rawScore : -Infinity);
  const hardVeto = Boolean(
    q ? q.hardVeto : (qOrAsset.hardVeto || qOrAsset.flatExtrusionVeto || qOrAsset.referenceHullVeto || qOrAsset.coloringVeto || qOrAsset.quality?.coloringVeto || qOrAsset.quality?.flatExtrusionVeto)
  );
  const passed = Boolean(q ? q.passed : (qOrAsset.passed ?? (qOrAsset.quality?.passed && !hardVeto)));
  if (!Number.isFinite(effective)) return {tier: 0, effective: -Infinity, fused: -Infinity, script: -Infinity};
  const tier = hardVeto ? 1 : (passed ? 3 : 2);
  return {tier, effective, fused, script};
}

export function compareQuality(a, b) {
  const ra = qualityRank(a);
  const rb = qualityRank(b);
  if (ra.tier !== rb.tier) return ra.tier - rb.tier;
  if (ra.effective !== rb.effective) return ra.effective - rb.effective;
  if (ra.fused !== rb.fused) return ra.fused - rb.fused;
  if (ra.script !== rb.script) return ra.script - rb.script;
  return 0;
}

export async function effectiveAsset(dir, asset, settings, cache = null) {
  if (!asset) return null;
  const activeCache = cache || createQualityCache();
  let verifiedFinalFields = null;
  if (asset.stage === 'final' && dir && typeof asset.parent === 'string' && uuid.test(asset.parent)) {
    const parent = await readReceiptCached(dir, asset.parent, activeCache);
    if (parent && verifyFinalSourceBinding(asset, parent).ok) {
      verifiedFinalFields = {
        partId: typeof parent.partId === 'string' ? parent.partId : (asset.partId || ''),
        components: parent.components,
        ...(parent.faces !== undefined ? {faces: parent.faces} : {}),
      };
    }
  }
  const q = await resolveQuality(dir, asset, settings, new Set(), activeCache);
  if (!q) return verifiedFinalFields ? {...asset, ...verifiedFinalFields} : asset;
  const score = Number.isFinite(q.effectiveScore) ? q.effectiveScore : null;
  return {
    ...asset,
    ...(verifiedFinalFields || {}),
    ...(q.hardVeto || q.corruptAudit ? {components: undefined} : {}),
    scriptScore: q.scriptScore,
    effectiveScore: q.effectiveScore,
    fusedScore: q.fusedScore,
    agentScore: q.agentScore,
    score,
    resolvedQuality: q,
    flatExtrusionVeto: q.flatExtrusionVeto,
    referenceHullVeto: q.referenceHullVeto,
    coloringVeto: q.coloringVeto,
    shapeVeto: q.shapeVeto,
    shapeScore: q.shapeScore,
    rubricVeto: q.rubricVeto,
    majorDefectVeto: q.majorDefectVeto,
    proofVeto: q.proofVeto,
    corruptAudit: q.corruptAudit,
    blindCriticUnavailable: q.blindCriticUnavailable,
    missingRequiredAudit: q.missingRequiredAudit,
    demotionVeto: q.demotionVeto,
    postDemotionScore: q.postDemotionScore,
    waiverApplied: q.waiverApplied,
    quality: asset.quality
      ? {...asset.quality, target: q.target, passed: q.passed, flatExtrusionVeto: q.flatExtrusionVeto, coloringVeto: q.coloringVeto}
      : {target: q.target, attempt: 1, limit: settings?.maxIterations ?? 5, passed: q.passed, bestScore: score},
  };
}

export function passes(asset,settings) {
  if (!asset) return false;
  if (asset.resolvedQuality && (!settings || asset.resolvedQuality.target === settings[asset.stage + 'Threshold'])) {
    return asset.resolvedQuality.passed === true;
  }
  const q = evaluateQuality(asset, null, settings);
  return Boolean(q?.passed);
}

// Re-selecting an older checkpoint or restarting a worker must not reset the budget.
export async function stageBudget(dir,run,stage,partId,settings,cache = null) {
  const activeCache = cache || createQualityCache();
  const history = (await listReceipts(dir)).filter(r=>r.createdBy===run && r.stage===stage && (r.partId||'')===(partId||''));
  let best = null;
  let bestQ = null;
  for (const r of history) {
    const q = await resolveQuality(dir, r, settings, new Set(), activeCache);
    if (q?.corruptAudit) continue;
    const candidate = q ? {...r, resolvedQuality: q, effectiveScore: q.effectiveScore} : r;
    if (!best || compareQuality(candidate, best) > 0) {
      best = candidate;
      bestQ = q;
    }
  }
  const bestScore = best
    ? (bestQ ? (Number.isFinite(bestQ.effectiveScore) ? bestQ.effectiveScore : null) : best.score)
    : (history.length ? null : undefined);
  return {
    target:settings[stage+'Threshold'],
    attempt:history.length,
    limit:settings.maxIterations,
    bestId:best?.id,
    bestScore,
  };
}

export function qualityMessage(asset,budget) {
  const {target,attempt,limit,bestId,bestScore} = budget;
  const stop = attempt>=limit;
  const q = asset?.resolvedQuality;
  const shownScore = q?.effectiveScore ?? asset?.effectiveScore ?? asset?.score ?? '未评分 / unscored';
  const trackDetail = q?.qualitySource === 'dual_track'
    ? ` (脚本/Script ${q.scoringBase ?? '—'}, 盲审/Agent ${q.agentScore ?? '—'}${q.waiverApplied ? ', 微透视豁免/Waiver' : ''})`
    : '';
  const vetoNote = (asset?.corruptAudit || q?.corruptAudit)
    ? ` · 独立审核记录损坏或被篡改 / Corrupted audit record`
    : (asset?.blindCriticUnavailable || q?.blindCriticUnavailable)
      ? ` · 独立三维盲审不可用 / Blind 3D critic unavailable`
      : (asset?.missingRequiredAudit || q?.missingRequiredAudit)
        ? ` · 缺少必需的独立三维盲审记录 / Missing required blind 3D audit`
        : (asset?.coloringVeto || asset?.quality?.coloringVeto || q?.coloringVeto)
          ? ` · 上色硬否决 / Coloring veto (${(asset.coloringVetoReasons || []).join(', ')})`
        : (asset?.referenceHullVeto || q?.referenceHullVeto)
          ? ` · 检测到直接导出/残留参考 Visual Hull 包络网格，必须使用真实几何建模 / Reference visual hull mesh violation`
          : (asset?.shapeVeto || q?.shapeVeto)
            ? ` · 三维形态盲测否决 (Shape/Volume ${asset?.shapeScore ?? q?.shapeScore ?? '未给分'}/10 < 7，需补齐真实三维体量与立体层次) / Blind 3D shape veto`
            : (asset?.rubricVeto || q?.rubricVeto)
              ? ` · 独立盲审单项未达底线 (Rubric min ${q?.weakest ?? '—'}/10) / Blind rubric floor veto`
              : (asset?.majorDefectVeto || q?.majorDefectVeto)
                ? ` · 独立盲审发现主缺陷 (major/critical defect) / Blind critic major defect veto`
                : (asset?.proofVeto || q?.proofVeto)
                  ? ` · 独立盲审未能通过图像防伪码核验 / Blind visual proof verification failed`
                  : (asset?.demotionVeto || q?.demotionVeto)
                    ? ` · 剔除问题参考图后可信视图得分不足 (${asset?.postDemotionScore ?? q?.postDemotionScore ?? '—'} < ${q?.scriptFloor ?? target})，需按可信视图重评修正 / Post-demotion score below floor`
                    : (asset?.flatExtrusionVeto || asset?.quality?.flatExtrusionVeto || q?.flatExtrusionVeto)
                      ? ` · 检测到平板拉伸体缺乏真实三维起伏 / Flat-extrusion veto`
                      : (q?.scriptFloorBlocked && q?.qualitySource === 'dual_track')
                        ? ` · 确定性几何/投影得分低于硬底线 (${q.scoringBase ?? '—'} < ${q.scriptFloor}) / Deterministic score below hard floor`
                        : '';
  return `${asset.partId || '整模'} · ${asset.stage} · ${shownScore} / ${target}${trackDetail}${vetoNote} · ${attempt}/${limit} · ${stop ? '达到迭代上限，已暂停 / Quality iteration limit reached; stop' : '评分未达标，请修正并重试 / Quality threshold not met; fix and retry this stage'}${bestId ? ` · 最佳 / best ${bestScore}: ${bestId}` : ''}`;
}

// Check the most recent revision of each upstream stage. Earlier failures of
// that same stage are audit history, not permanent vetoes on a repaired model.
export async function qualityIssue(dir,asset,settings,visited = new Set(),cache = null,{requireDisk = false} = {}) {
  if (!asset) return null;
  const activeCache = cache || createQualityCache();
  const makeCorruptIssue = (rec, reason) => {
    const stage = modelStages.includes(rec?.stage) ? rec.stage : 'clay';
    const cfg = settings ? modelSettings(settings) : modelSettings();
    return {
      ...(rec || {}),
      stage,
      partId: typeof rec?.partId === 'string' ? rec.partId : '',
      score: null,
      effectiveScore: null,
      corruptAudit: true,
      resolvedQuality: {
        stage,
        target: cfg[stage + 'Threshold'],
        qualitySource: 'corrupt_record',
        effectiveScore: null,
        passed: false,
        hardVeto: true,
        corruptAudit: true,
        vetoReasons: [reason],
      },
    };
  };
  try {
    let cur = (dir && typeof asset.id === 'string' && uuid.test(asset.id))
      ? (await readReceiptCached(dir, asset.id, activeCache))
      : asset;
    if (!cur) return makeCorruptIssue(asset, 'missing_checkpoint');
    if (visited.size >= MAX_LINEAGE_NODES) return makeCorruptIssue(cur, 'corrupt_parent_lineage');
    if (cur.id) {
      if (visited.has(cur.id)) return makeCorruptIssue(cur, 'cyclic_quality_lineage');
      visited.add(cur.id);
    }
    if (!extractSafeParentIds(cur).ok || hasInvalidQualityProtocol(cur)) {
      return makeCorruptIssue(cur, 'corrupt_parent_lineage');
    }
    let mustCheckDisk = Boolean(requireDisk || hasMeshDiskClaim(cur) || await isFormalMeshContext(dir, cur, activeCache));
    if (cur.stage === 'final') {
      if (typeof cur.parent !== 'string' || !uuid.test(cur.parent)) {
        return makeCorruptIssue(cur, 'invalid_final_parent');
      }
      if (dir && mustCheckDisk && !await verifyOnDiskMeshIntegrity(dir, cur, activeCache)) {
        return makeCorruptIssue(cur, 'corrupt_final_checkpoint');
      }
      const parent = await readReceiptCached(dir, cur.parent, activeCache);
      if (!parent) return makeCorruptIssue(cur, 'missing_final_source');
      if (visited.size >= MAX_LINEAGE_NODES) return makeCorruptIssue(parent, 'corrupt_parent_lineage');
      if (parent.id && visited.has(parent.id)) return makeCorruptIssue(cur, 'cyclic_quality_lineage');
      if (parent.id) visited.add(parent.id);
      if (!extractSafeParentIds(parent).ok || hasInvalidQualityProtocol(parent)) {
        return makeCorruptIssue(cur, 'corrupt_parent_lineage');
      }
      if (![...modelStages, 'assembly'].includes(parent.stage)) {
        return makeCorruptIssue(cur, 'invalid_final_source');
      }
      const binding = verifyFinalSourceBinding(cur, parent);
      if (!binding.ok) return makeCorruptIssue(cur, binding.reason);
      mustCheckDisk = Boolean(mustCheckDisk || hasMeshDiskClaim(parent));
      if (dir && mustCheckDisk && !await verifyOnDiskMeshIntegrity(dir, parent, activeCache)) {
        return makeCorruptIssue(cur, 'corrupt_final_source_checkpoint');
      }
      cur = parent;
    }
    if (cur.stage === 'assembly') {
      const asmCheck = validateAssemblyStructure(cur);
      if (!asmCheck.ok) return makeCorruptIssue(cur, asmCheck.reason);
      mustCheckDisk = Boolean(mustCheckDisk || hasMeshDiskClaim(cur));
      if (dir && mustCheckDisk && !await verifyOnDiskMeshIntegrity(dir, cur, activeCache)) {
        return makeCorruptIssue(cur, 'corrupt_assembly_checkpoint');
      }
      let firstComponentIssue = null;
      for (const component of cur.components) {
        const part = await readReceiptCached(dir, component.id, activeCache);
        if (!part || !modelStages.includes(part.stage) || part.partId !== component.partId ||
            !extractSafeParentIds(part).ok || hasInvalidQualityProtocol(part)) {
          return makeCorruptIssue(cur, 'invalid_assembly_components');
        }
        const partDisk = Boolean(mustCheckDisk || hasMeshDiskClaim(part));
        if (dir && partDisk && !await verifyOnDiskMeshIntegrity(dir, part, activeCache)) {
          return makeCorruptIssue(part, 'corrupt_assembly_component');
        }
        const issue = await qualityIssue(dir, part, settings, new Set(visited), activeCache, {requireDisk: partDisk});
        if (issue) {
          if (issue.corruptAudit) return issue;
          if (!firstComponentIssue) firstComponentIssue = issue;
        }
      }
      const mirrorConsistency = await verifyAssemblyMirrorConsistency(
        cur.components,
        id => readReceiptCached(dir, id, activeCache)
      );
      if (!mirrorConsistency.ok) {
        const failedPart = mirrorConsistency.failedPart;
        if (failedPart && modelStages.includes(failedPart.stage) && mirrorConsistency.reason === 'mirror_assembly_source_mismatch') {
          const effCfg = settings ? modelSettings(settings) : modelSettings();
          return {
            ...(await effectiveAsset(dir, failedPart, effCfg, activeCache)),
            score: null,
            effectiveScore: null,
            corruptAudit: true,
            resolvedQuality: {
              stage: failedPart.stage,
              target: effCfg[failedPart.stage + 'Threshold'],
              qualitySource: 'inherited_mirror',
              effectiveScore: null,
              passed: false,
              hardVeto: true,
              corruptAudit: true,
              vetoReasons: ['mirror_assembly_source_mismatch'],
            },
          };
        }
        return makeCorruptIssue(failedPart || cur, mirrorConsistency.reason || 'mirror_assembly_source_mismatch');
      }
      return firstComponentIssue;
    }
    if (!modelStages.includes(cur.stage)) return null;
    const rawReceipt = cur;
    const prior = priorAncestors(visited, rawReceipt.id);
    if (prior.size >= MAX_LINEAGE_NODES) {
      return makeCorruptIssue(rawReceipt, 'corrupt_parent_lineage');
    }
    mustCheckDisk = Boolean(mustCheckDisk || hasMeshDiskClaim(rawReceipt));
    if (rawReceipt.components !== undefined) {
      const compOrigin = await verifyModelComponentsOrigin(dir, rawReceipt, settings, prior, activeCache, {requireDisk: mustCheckDisk});
      if (!compOrigin.ok) return makeCorruptIssue(rawReceipt, compOrigin.reason || 'forged_model_components');
    }
    const stepPolicy = rec => settings || (Number.isFinite(rec?.quality?.target)
      ? modelSettings({[rec.stage + 'Threshold']: rec.quality.target})
      : modelSettings());
    const hasRawMirror = rawReceipt.mirroredFrom !== undefined && rawReceipt.mirroredFrom !== null && rawReceipt.mirroredFrom !== '';
    if (hasRawMirror) {
      if (dir && mustCheckDisk && !await verifyOnDiskMeshIntegrity(dir, rawReceipt, activeCache)) {
        return makeCorruptIssue(rawReceipt, 'corrupt_mirror_checkpoint');
      }
      const effCfg = stepPolicy(rawReceipt);
      const ownQ = await resolveQuality(dir, rawReceipt, effCfg, new Set(prior), activeCache, {requireDisk: mustCheckDisk});
      if (ownQ?.corruptAudit) return makeCorruptIssue(rawReceipt, ownQ.vetoReasons?.[0] || 'corrupt_quality_record');
      const ownSubthreshold = !ownQ?.passed ? await effectiveAsset(dir, rawReceipt, effCfg, activeCache) : null;
      if (typeof rawReceipt.mirroredFrom !== 'string' || !uuid.test(rawReceipt.mirroredFrom)) {
        return makeCorruptIssue(rawReceipt, 'invalid_mirror_source');
      }
      if (prior.has(rawReceipt.mirroredFrom) || rawReceipt.mirroredFrom === rawReceipt.id) {
        return makeCorruptIssue(rawReceipt, 'cyclic_quality_lineage');
      }
      if (prior.size + 1 >= MAX_LINEAGE_NODES) {
        return makeCorruptIssue(rawReceipt, 'corrupt_parent_lineage');
      }
      const primary = await readReceiptCached(dir, rawReceipt.mirroredFrom, activeCache);
      if (!primary || primary.stage !== rawReceipt.stage ||
          typeof rawReceipt.partId !== 'string' || !partKey.test(rawReceipt.partId) ||
          typeof primary.partId !== 'string' || !partKey.test(primary.partId) || primary.partId === rawReceipt.partId) {
        return makeCorruptIssue(rawReceipt, 'invalid_mirror_source');
      }
      const primaryDisk = Boolean(mustCheckDisk || hasMeshDiskClaim(primary));
      if (dir && primaryDisk && !await verifyOnDiskMeshIntegrity(dir, primary, activeCache)) {
        return makeCorruptIssue(primary, 'corrupt_mirror_source_checkpoint');
      }
      const primaryUpstreamIssue = await qualityIssue(dir, primary, settings, new Set(visited), activeCache, {requireDisk: primaryDisk});
      if (primaryUpstreamIssue?.corruptAudit) return primaryUpstreamIssue;
      return ownSubthreshold || primaryUpstreamIssue;
    }
    let index = modelStages.indexOf(rawReceipt.stage);
    const seen = new Set();
    const rawPart = typeof rawReceipt.partId === 'string' ? rawReceipt.partId : '';
    let r = rawReceipt;
    let firstStageIssue = null;
    while (index>=0) {
      if (index === 0 && r && r.stage === 'assembly' && rawReceipt.components !== undefined) {
        const asmTailIssue = await qualityIssue(dir, r, settings, priorAncestors(new Set([...prior, ...seen]), r.id), activeCache, {requireDisk: mustCheckDisk});
        if (asmTailIssue?.corruptAudit) return asmTailIssue;
        return firstStageIssue || asmTailIssue;
      }
      const rPart = r && typeof r.partId === 'string' ? r.partId : '';
      if (!r || seen.has(r.id) || prior.has(r.id) || rPart !== rawPart) {
        return makeCorruptIssue({...(r || rawReceipt), stage: modelStages[index], partId: rawPart}, 'missing_quality_prerequisite');
      }
      if (prior.size + seen.size >= MAX_LINEAGE_NODES) {
        return makeCorruptIssue(r, 'corrupt_parent_lineage');
      }
      if (!extractSafeParentIds(r).ok || hasInvalidQualityProtocol(r)) {
        return makeCorruptIssue(r, 'corrupt_parent_lineage');
      }
      mustCheckDisk = Boolean(mustCheckDisk || hasMeshDiskClaim(r));
      if (dir && mustCheckDisk && !await verifyOnDiskMeshIntegrity(dir, r, activeCache)) {
        return makeCorruptIssue(r, 'corrupt_upstream_checkpoint');
      }
      if (r !== rawReceipt && r.components !== undefined) {
        const subOrigin = await verifyModelComponentsOrigin(dir, r, settings, new Set([...prior, ...seen]), activeCache, {requireDisk: mustCheckDisk});
        if (!subOrigin.ok) return makeCorruptIssue(r, subOrigin.reason || 'forged_model_components');
      }
      seen.add(r.id);
      const rPrior = priorAncestors(new Set([...prior, ...seen]), r.id);
      const rHasMirror = r.mirroredFrom !== undefined && r.mirroredFrom !== null && r.mirroredFrom !== '';
      if (r.stage===modelStages[index] || (r.stage===modelStages[index+1] && rHasMirror)) {
        const effCfg = stepPolicy(r);
        if (rHasMirror) {
          const mirrorQ = await resolveQuality(dir, r, effCfg, rPrior, activeCache, {requireDisk: mustCheckDisk});
          if (mirrorQ?.corruptAudit) return makeCorruptIssue(r, mirrorQ.vetoReasons?.[0] || 'corrupt_quality_record');
          if (!mirrorQ?.passed && !firstStageIssue) {
            firstStageIssue = await effectiveAsset(dir, r, effCfg, activeCache);
          }
          if (typeof r.mirroredFrom !== 'string' || !uuid.test(r.mirroredFrom)) {
            return makeCorruptIssue(r, 'invalid_mirror_source');
          }
          if (prior.has(r.mirroredFrom) || seen.has(r.mirroredFrom)) {
            return makeCorruptIssue(r, 'cyclic_quality_lineage');
          }
          const primary = await readReceiptCached(dir, r.mirroredFrom, activeCache);
          if (!primary || primary.stage !== r.stage ||
              typeof r.partId !== 'string' || !partKey.test(r.partId) ||
              typeof primary.partId !== 'string' || !partKey.test(primary.partId) || primary.partId === r.partId) {
            return makeCorruptIssue(r, 'invalid_mirror_source');
          }
          const primaryDisk = Boolean(mustCheckDisk || hasMeshDiskClaim(primary));
          if (dir && primaryDisk && !await verifyOnDiskMeshIntegrity(dir, primary, activeCache)) {
            return makeCorruptIssue(primary, 'corrupt_mirror_source_checkpoint');
          }
          const branchVisited = new Set([...prior, ...seen]);
          const primaryIssue = await qualityIssue(dir, primary, settings, branchVisited, activeCache, {requireDisk: primaryDisk});
          if (primaryIssue?.corruptAudit) return primaryIssue;
          return firstStageIssue || primaryIssue || null;
        }
        const q = await resolveQuality(dir, r, effCfg, rPrior, activeCache, {requireDisk: mustCheckDisk});
        if (q?.corruptAudit) return makeCorruptIssue(r, q.vetoReasons?.[0] || 'corrupt_quality_record');
        if (!q?.passed && !firstStageIssue) {
          firstStageIssue = await effectiveAsset(dir, r, effCfg, activeCache);
        }
        if (--index<0) break;
      } else if (r.stage!==modelStages[index+1]) {
        return makeCorruptIssue({...r, stage: modelStages[index], partId: rawPart}, 'missing_quality_prerequisite');
      }
      r = (typeof r.parent === 'string' && uuid.test(r.parent)) ? await readReceiptCached(dir, r.parent, activeCache) : null;
    }
    return index < 0 ? firstStageIssue : makeCorruptIssue({...rawReceipt, stage: modelStages[index], partId: rawPart}, 'missing_quality_prerequisite');
  } catch {
    return makeCorruptIssue(asset, 'corrupt_quality_record');
  }
}

export async function verifyStagePrerequisites(dir, run, stage, partId, current, settings = null, cmd = 'build', cache = null) {
  const activeCache = cache || createQualityCache();
  const index = modelStages.indexOf(stage);
  if (index > 0) {
    const postAssemblyPaint = cmd !== 'build' && stage === 'coloring' && !partId && current?.stage === 'assembly';
    if (!current || (current.partId || '') !== partId || (![stage, modelStages[index - 1]].includes(current.stage) && !postAssemblyPaint)) {
      throw Error(`Quality gate: first complete ${modelStages[index - 1]} for ${partId || 'whole model'}`);
    }
    const source = await readReceiptCached(dir, current.id, activeCache);
    if (!source || source.stage !== current.stage || (source.partId || '') !== partId) {
      throw Error('Invalid quality source');
    }
    if (cmd === 'build' && source.components !== undefined) {
      throw Error('拼装后整模不能使用 build 清空重建，请直接在已拼装 FBX 上运行 coloring 或 material / Post-assembly models cannot use script rebuild (build); use coloring or material on the assembled FBX.');
    }
    const issue = await qualityIssue(dir, source, settings, new Set([cryptoRandomUuid()]), activeCache);
    if (issue && (settings ? (postAssemblyPaint || issue.stage !== stage || issue.corruptAudit) : issue.corruptAudit)) {
      const effPolicy = settings || modelSettings();
      throw Error(qualityMessage(issue, await stageBudget(dir, run, issue.stage, issue.partId ?? partId, effPolicy, activeCache)));
    }
  }
  return activeCache;
}

export async function beforeBuild(dir,run,stage,partId,current,settings,cmd='build') {
  const activeCache = await verifyStagePrerequisites(dir, run, stage, partId, current, settings, cmd);
  const budget = await stageBudget(dir,run,stage,partId,settings,activeCache);
  if (budget.attempt>=budget.limit) throw Error(qualityMessage({stage,partId,score:budget.bestScore},budget));
  return {...budget,attempt:budget.attempt+1};
}
