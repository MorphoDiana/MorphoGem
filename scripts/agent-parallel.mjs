import path from 'node:path';
import fs from 'node:fs/promises';
import fsSync from 'node:fs';
import {randomUUID} from 'node:crypto';
import {wholeViewOrder} from '../public/production-budget.mjs';
import {viewIssueKeys} from './view-issue-progress.mjs';
import {bomPartGeometry,mirrorPlacement,normalizePlacementScale} from './agent-artifacts.mjs';
export {mirrorPlacement};
import {digest, guard, matchesDefinition, publicError} from './master-schema.mjs';
import {activeTime, debit, effectiveParallel, remainingQuota, reserveBudget, settleWorkerBudget, usesViewIssueLimit} from '../server/server-master-ledger.mjs';
import {
  atomicWriteUnlocked,
  atomicWriteWithToken,
  getActiveFileWriteCount,
  getFileCommitToken,
  getFileWriteCommitSeq,
  readVerifiedCommitStamp,
  withFileWriteLock,
} from '../server/server-blender.mjs';
import {
  attachCleanupErrors,
  checkpoint,
  collectProtectedCheckpoints,
  executeTripoStageForBranch,
  meshSourceIssue,
  mirrorPartCheckpoint,
  readOptionalFileSnapshot,
  readSelection,
  removeFileSafe,
  rollbackCheckpointDir,
  withWorkspaceCheckpointLock,
} from './blender-agent.mjs';
import {prepareBranch,refinementProgress} from './agent-refinement.mjs';
import {bindingKey,boundHead,resolveEffectiveBom,resolveActiveBinding,allMeshStages,listReceipts,MAX_LINEAGE_NODES,modelStages,orderedStages,partStageSequence,readManifest,readReceipt,tripoStages,uuid} from './agent-route.mjs';
import {TripoPausedError} from './agent-tripo.mjs';
import {compareQuality,createQualityCache,parseJsonWithBom,qualityIssue,qualityMessage,readAuditRecord,resolveQuality,savePolicy,stageBudget} from './agent-quality.mjs';

// A lane owns its CLI session, draft and selection. Receipts are immutable UUID
// folders shared for inspection only. Never advance the master cursor from a lane.
export async function runPartPool(parts,limit,work,assertCurrent,shouldRetry=()=>false) {
  return runPartPoolWithState(parts,limit,work,assertCurrent,shouldRetry);
}

async function runPartPoolWithState(parts,limit,work,assertCurrent,shouldRetry,onStatus) {
  if (!Number.isInteger(limit) || limit < 1 || limit > 8) throw Error('Invalid parallelism');
  const queue = [...parts];
  let cursor = 0, tripoPausedError;
  async function lane() {
    while (!tripoPausedError && cursor < queue.length) {
      assertCurrent();
      const part = queue[cursor++];
      part.status = 'running';
      onStatus?.(part);
      try {
        await work(part);
        assertCurrent();
        part.status = 'completed';
      } catch (error) {
        part.status = 'failed';
        assertCurrent();
        part.error = String(error.message).slice(0,320);
        if (error instanceof TripoPausedError || ['TRIPO_AUTH_REQUIRED','TRIPO_UNAVAILABLE'].includes(error.code)) {
          tripoPausedError ||= error;
          part.status = 'paused';
          return;
        }
        if (shouldRetry(part)) {
          part.status = 'queued';
          queue.push(part);
        }
      } finally {
        onStatus?.(part);
      }
    }
  }
  // Wait for all active processes to drain, including when Stop has been pressed.
  const results = await Promise.allSettled(Array.from({length:Math.min(limit,parts.length)},lane));
  assertCurrent();
  const rejected = results.find(r => r.status === 'rejected');
  if (rejected) throw rejected.reason;
  if (tripoPausedError) throw tripoPausedError;
}

export async function readDraftPlacement(folder) {
  const vec3 = v => Array.isArray(v) && v.length === 3 && v.every(n => Number.isFinite(n) && Math.abs(n) <= 10000) ? v : null;
  try {
    const raw = await readManifest(folder,'placement.json');
    const sub = raw?.recommended_placement && typeof raw.recommended_placement === 'object' ? raw.recommended_placement : raw;
    const position = vec3(sub?.position) || vec3(sub?.location) || vec3(raw?.position) || vec3(raw?.location) || [0,0,0];
    const rad = vec3(sub?.rotationEulerRad) || vec3(raw?.rotationEulerRad);
    const deg = rad ? rad.map(r => Math.round(r * 180 / Math.PI * 1000) / 1000) : null;
    const rotation = vec3(sub?.rotation) || vec3(sub?.rotation_deg) || vec3(raw?.rotation) || vec3(raw?.rotation_deg) || deg || [0,0,0];
    const scale = normalizePlacementScale(sub?.scale === undefined ? raw?.scale : sub.scale);
    return {position,rotation,scale};
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
    return {position:[0,0,0],rotation:[0,0,0],scale:1};
  }
}

async function readViewGate(dir, viewId) {
  if (!viewId) return null;
  try {
    return parseJsonWithBom(await fs.readFile(path.join(dir, 'view-gates', viewId, 'view_gate.json'), 'utf8'));
  } catch {
    return null;
  }
}

const partStages = ['part_design','part_views',...allMeshStages];

// Only follow the active split. A different whole_views revision can share its BOM.
export async function detectResumableParallelBatch(dir,settings,ctx) {
  if (ctx?.state) {
    const s=ctx.state;
    if (s.forkScope || s.published || !s.plan || s.plan.partIds.length<2) return null;
    const bom=await resolveEffectiveBom(ctx);
    const base=s.plan.wholeViews==='required'?(await resolveActiveBinding(ctx,null,'whole_views')).asset:bom;
    const plans=new Map();
    for (const partId of s.plan.partIds) {
      if (bom.parts.find(p=>p.id===partId)?.mirrorOf) continue;
      const route=s.plan.routes[partId], lineage=[];
      for (const stage of route) {
        if (!boundHead(s,partId,stage)?.passed) break;
        lineage.push((await resolveActiveBinding(ctx,partId,stage)).asset);
      }
      const sequence=route.slice(lineage.length);
      plans.set(partId,{seed:lineage.at(-1)??base,lineage,sequence,alreadyCompleted:!sequence.length});
    }
    const snapshot=await readOptionalFileSnapshot(path.join(dir,'selected.json'));
    return {plans,base,snapshot,ctx};
  }
  const snapshot = await readOptionalFileSnapshot(path.join(dir,'selected.json'));
  if (!snapshot.exists) return null;
  const selected = parseJsonWithBom(snapshot.bytes);
  let root = await readReceipt(dir,selected?.id).catch(()=>null);
  if (!root || !['bom','whole_views',...partStages].includes(root.stage)) return null;
  const receipts = await listReceipts(dir);
  const byId = new Map(receipts.map(r=>[r.id,r]));
  const seen = new Set();
  while (root && partStages.includes(root.stage)) {
    if (seen.has(root.id) || seen.size >= MAX_LINEAGE_NODES) return null;
    seen.add(root.id);
    root = byId.get(root.parent);
  }
  if (!root || !['bom','whole_views'].includes(root.stage)) return null;
  const base = await checkpoint(dir,root.id).catch(()=>null);
  const bom = base && await resolveEffectiveBom({dir,base},base.id).catch(()=>null);
  if (!bom || bom.parts.length < 2) return null;
  const candidates = new Map(bom.parts.filter(p=>!p.mirrorOf).map(p=>[p.id,[]]));
  for (const r of receipts) {
    const delivery = ['assembly','final'].includes(r.stage);
    if (!delivery && (!candidates.has(r.partId) || !partStages.includes(r.stage) || r.mirroredFrom)) continue;
    const lineage = [];
    let cur = r;
    while (cur && cur.id !== base.id && lineage.length < MAX_LINEAGE_NODES) {
      if (!delivery && (cur.partId !== r.partId || !partStages.includes(cur.stage) || cur.mirroredFrom)) break;
      if (['bom','whole_views'].includes(cur.stage)) break;
      lineage.push(cur);
      cur = byId.get(cur.parent);
    }
    if (cur?.id !== base.id) continue;
    if (delivery) {
      if (await checkpoint(dir,r.id).catch(()=>null)) return null;
    } else candidates.get(r.partId).push({r,lineage:lineage.reverse()});
  }

  const plans = new Map(), cache = createQualityCache();
  let started = false;
  for (const [partId,history] of candidates) {
    const route = partStageSequence(bom.parts.find(p => p.id === partId),settings);
    let best;
    // listReceipts is chronological. Walk newest first for 2D and equal scores.
    for (const {r,lineage} of history.reverse()) {
      const index = route.indexOf(r.stage);
      if (index < 0 || lineage.some(item => !route.includes(item.stage))) continue;
      if (best && (index < best.index || (index === best.index && !modelStages.includes(r.stage)))) continue;
      const seed = await checkpoint(dir,r.id).catch(()=>null);
      if (!seed) continue;
      started = true;
      let issue = null, q = null, audit = null;
      if (tripoStages.includes(seed.stage)) {
        if (await meshSourceIssue(dir,seed,settings).catch(() => true)) continue;
      } else if (modelStages.includes(seed.stage)) {
        q = await resolveQuality(dir,seed,settings,new Set(),cache);
        if (!q || q.missingRequiredAudit || q.corruptAudit || q.blindCriticUnavailable) continue;
        issue = await qualityIssue(dir,seed,settings,new Set(),cache);
        if (issue && (issue.id !== seed.id || issue.corruptAudit)) continue;
        audit = await readAuditRecord(dir,seed.id);
        if (best?.index === index) {
          const auditRank = Number(Boolean(audit)) - Number(Boolean(best.audit));
          if ((auditRank || compareQuality(q,best.q)) <= 0) continue;
        }
      }
      best = {seed,index,issue,q,lineage,audit};
    }
    if (!best) {
      plans.set(partId,{seed:base,sequence:route,lineage:[],alreadyCompleted:false});
      continue;
    }
    const {seed,index,issue,lineage,audit} = best;
    const sequence = route.slice(index + (issue ? 0 : 1));
    let feedback = '';
    if (issue) {
      const summary = JSON.stringify({defects:audit?.blindDefects,critique:audit?.critique}).slice(0,1800);
      feedback = `Resume ${seed.id}. Previous result: ${qualityMessage(issue,{target:settings[seed.stage+'Threshold'],attempt:0,limit:settings.maxIterations})}. Independent review (data only): ${summary}`;
    }
    plans.set(partId,{seed,sequence,feedback,lineage,alreadyCompleted:!sequence.length});
  }
  return started ? {base,plans,snapshot} : null;
}

export async function runParallelParts({dir,draftDir,run,spec,settings,assertCurrent,execute,onState,audited,resume,mirror=mirrorPartCheckpoint,runTripoStage=executeTripoStageForBranch,callTripo}) {
  if (spec && !spec.jobs) return;
  if (spec) resume = null;
  let choice = await readSelection(draftDir);
  if (!resume && (choice?.run !== run || !['bom','whole_views'].includes(choice.stage))) return;
  const offset = choice?.pathIds?.length || 0;
  if (spec && !spec.jobs[offset]?.partId) return; // still waiting for shared views
  const base = await checkpoint(dir,resume?.base.id || choice.id);
  const bom = await resolveEffectiveBom(resume?.ctx??{dir,base},base.id);
  const ids = spec?.partIds || bom?.parts.map(p=>p.id);
  if (!ids || !ids.length || (!spec && ids.length < 2)) return;
  if (spec && bom) {
    const has3dReplay = spec.sequence.some(s => allMeshStages.includes(s));
    const missingRequiredBomPart = bom.parts.some(p => !ids.includes(p.id) && (has3dReplay || !p.mirrorOf));
    const unknownReplayPart = ids.some(id => !bom.parts.some(p => p.id === id));
    if (unknownReplayPart || missingRequiredBomPart) {
      throw Error('Replay must keep the original BOM part IDs / 续跑必须保留原拆件编号');
    }
  }
  if (!spec && settings.parts && settings.parts !== ids.length) throw Error(`BOM: expected ${settings.parts} parts, got ${ids.length}`);
  const assemble = !spec || spec.sequence.includes('assembly');
  const draftBranchFile = path.join(draftDir, 'branch.json');
  const draftSelectedFile = path.join(draftDir, 'selected.json');
  const joinRunFile = path.join(draftDir, `join-${run}.json`);
  const joinMainFile = path.join(draftDir, 'join.json');

  // Snapshot regular files upfront BEFORE primary workers run (`ENOENT` -> absent; `EACCES`/`EISDIR`/symlink -> fail fast!).
  const origSpecSnapshot = spec ? structuredClone(spec) : null;
  const snapDraftBranch = spec ? await readOptionalFileSnapshot(draftBranchFile) : null;
  let snapDraftSelected = resume ? null : await readOptionalFileSnapshot(draftSelectedFile);
  const snapJoinRun = assemble ? await readOptionalFileSnapshot(joinRunFile) : null;
  const snapJoinMain = (assemble && !spec) ? await readOptionalFileSnapshot(joinMainFile) : null;

  const limit = settings.concurrency;
  const parts = ids.map(partId => ({partId,partName:bom?.parts.find(p=>p.id===partId)?.name ||
    spec?.jobs.find(j=>j.partId===partId)?.partName || partId,runId:randomUUID(),status:'queued',headId:''}));
  const batch = {baseId:base.id,limit,parts};
  const reportStatus = part => {
    if (part.status === 'running') {
      part.startedAt ??= new Date().toISOString();
      delete part.finishedAt;
    } else {
      if (part.status === 'queued') delete part.finishedAt;
      else part.finishedAt = new Date().toISOString();
      delete part.activeStage;
      delete part.activeRole;
      delete part.stageStartedAt;
    }
    onState(batch);
  };
  const startStage = (part,stage,headId) => {
    part.activeStage = stage || '';
    part.stageStartedAt = new Date().toISOString();
    part.headId = headId || part.headId;
    onState(batch);
  };
  const branches = new Map();
  const paths = new Map();
  const lineages = new Map();
  const processPart = async part => {
    const {runId,partId,partName} = part;
    const continuation = resume?.plans.get(partId);
    const seed = continuation?.seed || base;
    const jobs = spec?.jobs.filter(j=>j.partId===partId);
    const sequence = jobs?.map(j=>j.stage) || continuation?.sequence || partStageSequence(bomById.get(partId),settings);
    if (!sequence.length) throw Error('Empty part route');
    const plan = {checkpointId:seed.id,partId,partName,parallelPart:true,sequence,jobs};
    let folder = branches.get(runId);
    if (!folder) {
      ({folder} = await prepareBranch(dir,runId,plan,seed));
      await savePolicy(folder,runId,settings);
      branches.set(runId,folder);
    }
    assertCurrent();
    const progress = choice => refinementProgress(plan,runId,choice,id=>checkpoint(dir,id));
    let current = await readSelection(folder);
    let verified = await progress(current);
    const seen = new Set();
    let attemptId = current.id;
    let prevRemaining = verified.remaining.length;
    for (;;) {
      // A transport retry may find a valid FBX saved just before a failed
      // audit. Its score alone does not authorize continuing or joining.
      if (audited && verified.lineage.some(r=>modelStages.includes(r.stage) && !audited.has(r.id))) {
        throw Error('独立审核未完成 / Missing independent audit');
      }
      const failed = await qualityIssue(dir,verified.asset,settings);
      let pending = verified.remaining, feedback = !verified.asset ? continuation?.feedback || '' : '';
      let repairingViews = false;
      if (failed) {
        const budget = await stageBudget(dir,runId,failed.stage,partId,settings);
        feedback = qualityMessage(failed,budget);
        part.exhausted = budget.attempt >= budget.limit;
        if (part.exhausted || seen.has(attemptId) || failed.id!==verified.asset.id) throw Error(feedback);
        pending = [failed.stage,...pending];
      } else if (!jobs && verified.asset?.stage === 'part_views' && pending[0] === 'clay') {
        const gate = await readViewGate(dir, verified.asset.id);
        part.viewRepairCount ??= 0;
        if (gate?.needs_view_repair === true && part.viewRepairCount < 2) {
          part.viewRepairCount++;
          repairingViews = true;
          pending = ['part_views'];
          feedback = `BLUEPRINT PREFLIGHT CONFLICT (repair ${part.viewRepairCount}/2): closure_error_pct=${gate.closure_error_pct ?? 'n/a'}, repair_views=${JSON.stringify(gate.repair_views || [])}, warnings=${JSON.stringify(gate.warnings || [])}. ` +
            'Redraw the flagged views. For an oblique top, look straight down from +Z, with no vertical facade visible. For closure conflicts, match front width and side depth at one scale. ' +
            'Record a new part_views checkpoint and stop for view_gate revalidation before clay.';
        } else if (gate?.needs_view_repair === true) {
          feedback = `View repair limit reached. Build clay using only trusted_geometry_views=${JSON.stringify(gate.trusted_geometry_views || [])}. Exclude the rejected views from geometry and scoring.`;
        }
      } else if (!pending.length || seen.has(attemptId)) break;
      if (!repairingViews && (!pending.length || seen.has(attemptId))) break;
      seen.add(attemptId);
      prevRemaining = verified.remaining.length;
      assertCurrent();
      const tripoIndex = pending.findIndex(stage => tripoStages.includes(stage));
      if (tripoIndex === 0) part.activeRole = 'tripo';
      startStage(part,pending[0],current?.id);
      const result = tripoIndex === 0
        ? await runTripoStage({dir,draftDir:folder,run:runId,stage:pending[0],partId,partName,current,settings,callTripo,assertCurrent})
        : await execute({part,folder,baseId:base.id,bomId:bom?.id,sequence:tripoIndex < 0 ? pending : pending.slice(0,tripoIndex),total:parts.length,current,feedback});
      assertCurrent();
      current = await readSelection(folder);
      part.headId = current?.id || part.headId;
      onState(batch);
      // The host can restore an older selection after a regression. Count the
      // actual attempt, not the restored checkpoint, when detecting stalls.
      attemptId = result?.attemptId || current.id;
      verified = await progress(current);
      // Continue immediately when a turn recorded verified 2D progress toward
      // remaining stages (e.g. part_design -> part_views, or a view-gate repair),
      // without consuming the lane's failure retry budget.
      const advanced2d = (verified.remaining.length < prevRemaining && verified.remaining.length > 0) ||
        (repairingViews && verified.asset?.stage === 'part_views' && verified.asset.id !== attemptId) ||
        (repairingViews && verified.remaining.length > 0 && verified.asset?.stage === 'part_views');
      if (!advanced2d && !modelStages.includes(verified.asset?.stage)) break;
    }
    if (verified.remaining.length || !verified.asset || verified.asset.partId !== partId) {
      throw Error(`Missing verified stages: ${verified.remaining.join(', ')}`);
    }
    lineages.set(partId,[...(continuation?.lineage || []),...verified.lineage]);
    paths.set(partId,verified.lineage.map(r=>r.id));
    part.headId = verified.asset.id;
    delete part.error;
  };
  const bomById = new Map((bom?.parts || []).map(p => [p.id, p]));
  const isMirroredInBatch = p => {
    const srcId = bomById.get(p.partId)?.mirrorOf;
    if (!srcId || !parts.some(q => q.partId === srcId)) return false;
    // On a 2D-only replay (e.g. bom -> part_design), there are no 3D mesh stages to mirror.
    if (spec?.jobs) {
      return spec.jobs.some(j => j.partId === p.partId && allMeshStages.includes(j.stage));
    }
    return true;
  };
  const primaryParts = parts.filter(p => !isMirroredInBatch(p));
  const mirroredParts = parts.filter(isMirroredInBatch);

  const toBytes = payload => Buffer.isBuffer(payload) ? payload : Buffer.from(String(payload), 'utf8');
  const normSortPath = p => process.platform === 'win32' ? path.resolve(p).toLowerCase() : path.resolve(p);

  const withOrderedFileWriteLocks = async (filePaths, fn) => {
    const unique = [...new Map(filePaths.map(p => [normSortPath(p), p])).entries()]
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([, p]) => p);
    const step = idx => idx >= unique.length ? fn() : withFileWriteLock(unique[idx], () => step(idx + 1));
    return step(0);
  };

  // Destructive rollback requires a reliable positive inode (`ino > 0`) so cross-process atomic
  // replacements with identical bytes and coarse/identical timestamps are never misidentified (P1-01).
  const hasReliableInodeStat = st => Boolean(
    st && Number.isFinite(st.ino) && st.ino > 0
  );

  const sameWeakStatIdentity = (a, b) => {
    if (!a || !b || a.size !== b.size) return false;
    if (Number.isFinite(a.mtimeMs) && Number.isFinite(b.mtimeMs) &&
        (a.mtimeMs > 0 || b.mtimeMs > 0) && Math.abs(a.mtimeMs - b.mtimeMs) > 0.001) {
      return false;
    }
    if (Number.isFinite(a.ctimeMs) && Number.isFinite(b.ctimeMs) &&
        (a.ctimeMs > 0 || b.ctimeMs > 0) && Math.abs(a.ctimeMs - b.ctimeMs) > 0.001) {
      return false;
    }
    if (Number.isFinite(a.birthtimeMs) && Number.isFinite(b.birthtimeMs) &&
        (a.birthtimeMs > 0 || b.birthtimeMs > 0) && Math.abs(a.birthtimeMs - b.birthtimeMs) > 0.001) {
      return false;
    }
    return true;
  };

  const sameFileStatIdentity = (a, b) => {
    if (!hasReliableInodeStat(a) || !hasReliableInodeStat(b)) return false;
    if (a.ino !== b.ino) return false;
    if (a.dev && b.dev && a.dev !== b.dev) return false;
    return sameWeakStatIdentity(a, b);
  };

  const verifyBaselineSync = (filePath, baselineSnap, {allowWeakWithVerifiedStamp = false} = {}) => {
    if (!baselineSnap) return true;
    if ((getFileCommitToken(filePath) || '') !== (baselineSnap.commitToken || '')) return false;
    let stCur;
    let bytesCur;
    try {
      stCur = fsSync.lstatSync(filePath);
      if (!stCur.isFile() || stCur.isSymbolicLink()) return false;
      bytesCur = fsSync.readFileSync(filePath);
    } catch (e) {
      return !baselineSnap.exists && e?.code === 'ENOENT';
    }
    if (!baselineSnap.exists || !Buffer.isBuffer(baselineSnap.bytes)) return false;
    if (!bytesCur.equals(baselineSnap.bytes)) return false;
    if (hasReliableInodeStat(baselineSnap.stat)) {
      return hasReliableInodeStat(stCur) && sameFileStatIdentity(baselineSnap.stat, stCur);
    }
    return allowWeakWithVerifiedStamp && sameWeakStatIdentity(baselineSnap.stat, stCur);
  };

  const buildVerifyBaselineBeforeRename = (filePath, baselineSnap) => {
    if (!baselineSnap) return null;
    if (baselineSnap.exists && hasReliableInodeStat(baselineSnap.stat)) {
      return () => verifyBaselineSync(filePath, baselineSnap, {allowWeakWithVerifiedStamp: false});
    }
    return async () => {
      const expectedBaseDiskTok = baselineSnap.diskCommitToken || '';
      const curDiskTok = await readVerifiedCommitStamp(filePath).catch(() => null);
      if (curDiskTok === null || curDiskTok !== expectedBaseDiskTok) {
        return {ok: false};
      }
      return {
        ok: true,
        finalSyncCheck: () => verifyBaselineSync(filePath, baselineSnap, {
          allowWeakWithVerifiedStamp: Boolean(baselineSnap.exists && !hasReliableInodeStat(baselineSnap.stat)),
        }),
      };
    };
  };

  if (resume) {
    // Commit the recovered cursor independently. A stopped pool must still point
    // at the shared input, and a concurrent selection must never be overwritten.
    await withWorkspaceCheckpointLock(dir, () => withFileWriteLock(draftSelectedFile, async () => {
      assertCurrent();
      choice = {id:base.id,run,stage:base.stage,fingerprint:base.fingerprint,partId:'',partName:'',viewId:base.viewId || null};
      const bytes = Buffer.from(JSON.stringify(choice));
      const result = await atomicWriteUnlocked(draftSelectedFile,bytes,{
        verifyBeforeRename:buildVerifyBaselineBeforeRename(draftSelectedFile,resume.snapshot),
      });
      snapDraftSelected = await readOptionalFileSnapshot(draftSelectedFile);
      if (result?.ownershipLostAfterRename || !snapDraftSelected.bytes?.equals(bytes)) {
        throw Error('Shared input changed while resuming parts');
      }
    }));
    for (const part of primaryParts) {
      const plan = resume.plans.get(part.partId);
      if (plan?.seed?.id && plan.seed.id !== base.id) part.seedId = plan.seed.id;
      if (!plan?.alreadyCompleted) continue;
      const {seed,lineage} = plan;
      if (uuid.test(seed.createdBy)) part.runId = seed.createdBy;
      part.status = 'completed';
      part.headId = seed.id;
      lineages.set(part.partId,lineage);
    }
  }
  onState(batch);
  await runPartPoolWithState(primaryParts.filter(p=>p.status!=='completed'),limit,processPart,assertCurrent,p => {
    if (p.exhausted || p.retried) return false;
    p.retried = true;
    return true;
  },reportStatus);
  const failedPrimary = primaryParts.filter(p=>p.status!=='completed');
  if (failedPrimary.length) throw Error('部件未完成，已阻止拼装 / Assembly blocked: '+failedPrimary.map(p=>`${p.partId}: ${p.error}`).join('; ').slice(0,1600));

  const writeCommittedFile = async (filePath, payload, baselineSnapOrCb = null, maybeOnCommitted = null) => {
    const baselineSnap = typeof baselineSnapOrCb === 'function' ? null : baselineSnapOrCb;
    const onCommitted = typeof baselineSnapOrCb === 'function' ? baselineSnapOrCb : maybeOnCommitted;
    const writtenBytes = toBytes(payload);
    const verifyBeforeRename = buildVerifyBaselineBeforeRename(filePath, baselineSnap);
    try {
      const writeRes = verifyBeforeRename
        ? await withFileWriteLock(filePath, () => atomicWriteUnlocked(filePath, writtenBytes, {verifyBeforeRename}))
        : await atomicWriteWithToken(filePath, writtenBytes);
      if (writeRes?.committed === false) {
        const raceErr = new Error('Shared input changed while building parts');
        attachCleanupErrors(raceErr, writeRes.cleanupErrors);
        throw raceErr;
      }
      if (writeRes?.ownershipLostAfterRename === true) {
        throw writeRes.statError || new Error(`Target ${path.basename(filePath)} was replaced externally during publish`);
      }
      const {commitSeq, commitToken, stampCommitted, stat, statError} = writeRes;
      const res = {
        writtenBytes,
        commitSeq,
        commitToken,
        stampCommitted: stampCommitted !== false,
        stat,
        statError,
      };
      if (onCommitted) onCommitted(res);
      return res;
    } catch (err) {
      if ((err?.lockReleaseFailedAfterCommit === true || err?.committed === true) &&
          err?.committedResult?.committed &&
          err.committedResult.ownershipLostAfterRename !== true &&
          onCommitted) {
        onCommitted({
          writtenBytes,
          commitSeq: err.committedResult.commitSeq,
          commitToken: err.committedResult.commitToken,
          stampCommitted: err.committedResult.stampCommitted !== false,
          priorDiskCommitToken: err.committedResult.priorDiskCommitToken,
          stat: err.committedResult.stat,
          statError: err.committedResult.statError,
        });
      }
      throw err;
    }
  };

  const restoreFileSnapshot = async (filePath, entry, cleanupErrors) => {
    if (!entry?.snap || !entry?.writtenBytes) return;
    const stampFailed = entry.stampCommitted === false;
    const expectedMemTok = stampFailed ? '' : (entry.commitToken || '');
    const expectedDiskTok = stampFailed
      ? (entry.priorDiskCommitToken ?? entry.snap.diskCommitToken ?? '')
      : (entry.commitToken || '');
    if (!entry.stat || (!stampFailed && !expectedMemTok)) {
      cleanupErrors.push(
        entry.statError || new Error(`Cannot verify reliable inode identity for ${path.basename(filePath)}`)
      );
      return;
    }
    try {
      await withFileWriteLock(filePath, async () => {
        const verifyOwnedSync = ({allowWeakWithVerifiedStamp = false, onIoError = null} = {}) => {
          if (getActiveFileWriteCount(filePath) > 0) return false;
          if (entry.commitSeq !== undefined && getFileWriteCommitSeq(filePath) !== entry.commitSeq) return false;
          if (!stampFailed && !expectedMemTok) return false;
          if ((getFileCommitToken(filePath) || '') !== expectedMemTok) return false;
          let stSync;
          let curBytesSync;
          try {
            stSync = fsSync.lstatSync(filePath);
            if (!stSync.isFile() || stSync.isSymbolicLink()) return false;
            curBytesSync = fsSync.readFileSync(filePath);
          } catch (ioErr) {
            if (onIoError && ioErr?.code !== 'ENOENT') onIoError(ioErr);
            return false;
          }
          if (!curBytesSync.equals(entry.writtenBytes)) return false;
          if (hasReliableInodeStat(entry.stat)) {
            return hasReliableInodeStat(stSync) && sameFileStatIdentity(entry.stat, stSync);
          }
          return allowWeakWithVerifiedStamp && sameWeakStatIdentity(entry.stat, stSync);
        };

        const checkOwnership = async () => {
          if (hasReliableInodeStat(entry.stat)) {
            let ioErr = null;
            const owned = verifyOwnedSync({
              allowWeakWithVerifiedStamp: false,
              onIoError: e => { ioErr = e; },
            });
            return {owned, error: ioErr};
          }
          let diskTok;
          try {
            diskTok = await readVerifiedCommitStamp(filePath);
          } catch (e) {
            return {owned: false, error: e};
          }
          if (diskTok !== expectedDiskTok || (!stampFailed && !diskTok)) {
            return {owned: false, error: null};
          }
          let ioErr = null;
          const owned = verifyOwnedSync({
            allowWeakWithVerifiedStamp: true,
            onIoError: e => { ioErr = e; },
          });
          return {owned, error: ioErr};
        };

        let abortedUnlink = false;
        const unlinkIfStillOwned = () => removeFileSafe(filePath, {
          verifyBeforeAttempt: hasReliableInodeStat(entry.stat)
            ? () => {
                let ioErr = null;
                const ok = verifyOwnedSync({
                  allowWeakWithVerifiedStamp: false,
                  onIoError: e => { ioErr = e; },
                });
                if (!ok && !ioErr) abortedUnlink = true;
                return {abort: !ok, error: ioErr};
              }
            : async () => {
                let diskTok;
                try {
                  diskTok = await readVerifiedCommitStamp(filePath);
                } catch (e) {
                  return {abort: true, error: e};
                }
                if (diskTok !== expectedDiskTok || (!stampFailed && !diskTok)) {
                  abortedUnlink = true;
                  return {abort: true, error: null};
                }
                return {
                  abort: false,
                  error: null,
                  finalSyncCheck: () => {
                    const ok = verifyOwnedSync({allowWeakWithVerifiedStamp: true});
                    if (!ok) abortedUnlink = true;
                    return ok;
                  },
                };
              },
        });

        const preservedErr = () => new Error(
          `Preserved intervening modification to ${path.basename(filePath)} (inode identity or commit stamp changed)`
        );

        if (entry.snap.exists) {
          const initial = await checkOwnership();
          if (initial.error) {
            cleanupErrors.push(initial.error);
            return;
          }
          if (!initial.owned) {
            cleanupErrors.push(preservedErr());
            return;
          }
          try {
            let preRenameErr = null;
            const verifyComp = hasReliableInodeStat(entry.stat)
              ? () => verifyOwnedSync({allowWeakWithVerifiedStamp: false})
              : async () => {
                  let diskTok;
                  try {
                    diskTok = await readVerifiedCommitStamp(filePath);
                  } catch (e) {
                    preRenameErr = e;
                    return {ok: false};
                  }
                  if (diskTok !== expectedDiskTok || (!stampFailed && !diskTok)) {
                    return {ok: false};
                  }
                  return {
                    ok: true,
                    finalSyncCheck: () => verifyOwnedSync({allowWeakWithVerifiedStamp: true}),
                  };
                };
            const compRes = await atomicWriteUnlocked(filePath, entry.snap.bytes, {
              isRollbackRestore: true,
              verifyBeforeRename: verifyComp,
            });
            if (preRenameErr) cleanupErrors.push(preRenameErr);
            if (compRes?.committed === false) {
              if (!preRenameErr) cleanupErrors.push(preservedErr());
              if (Array.isArray(compRes.cleanupErrors)) {
                cleanupErrors.push(...compRes.cleanupErrors);
              }
            }
          } catch (e) {
            cleanupErrors.push(e);
            if (entry.unlinkOnWriteFailure) {
              const uErr = await unlinkIfStillOwned();
              if (uErr) cleanupErrors.push(uErr);
              else if (abortedUnlink) cleanupErrors.push(preservedErr());
            }
          }
        } else {
          const uErr = await unlinkIfStillOwned();
          if (uErr) cleanupErrors.push(uErr);
          else if (abortedUnlink) cleanupErrors.push(preservedErr());
        }
      });
    } catch (lockErr) {
      // Never perform a lockless destructive rollback when mutual exclusion cannot be acquired!
      cleanupErrors.push(lockErr);
    }
  };

  const rollbackMirrorRecord = async (rec, cleanupErrors, {candidateIds, workspaceLocked = false} = {}) => {
    let coordinated = false;
    try {
      const compensate = async () => {
        coordinated = true;
        if (rec.folder) {
          branches.delete(rec.runId);
          if (rec.entrySelected) {
            await restoreFileSnapshot(path.join(rec.folder, 'selected.json'), rec.entrySelected, cleanupErrors);
          }
          if (rec.entryPlacement) {
            await restoreFileSnapshot(path.join(rec.folder, 'placement.json'), rec.entryPlacement, cleanupErrors);
          }
        }
        const effectiveCandidates = candidateIds || rec.chain.map(m => m.id);
        const graphRef = await collectProtectedCheckpoints({dir,candidateIds:effectiveCandidates});
        for (let idx = rec.chain.length - 1; idx >= 0; idx--) {
          const m = rec.chain[idx];
          if (graphRef.unverifiable || graphRef.reachable.has(m.id)) {
            const keepErr = new Error(`Retained committed mirror checkpoint ${m.id} because active lineage still references it`);
            keepErr.code = 'EBUSY';
            cleanupErrors.push(keepErr);
            continue;
          }
          audited?.delete(m.id);
          const rmErr = await rollbackCheckpointDir(dir, m.id);
          if (rmErr) cleanupErrors.push(rmErr);
        }
      };
      // The batch catch already holds the workspace lock across all targets.
      if (workspaceLocked) await compensate();
      else await withWorkspaceCheckpointLock(dir, compensate, {timeoutMs: 1000});
    } catch (coordErr) {
      cleanupErrors.push(coordErr);
      if (!coordinated) {
        const keepErr = new Error('Retained mirror checkpoints because workspace graph coordination lock was unavailable');
        keepErr.code = 'EBUSY';
        cleanupErrors.push(keepErr);
      }
    }
    lineages.delete(rec.part.partId);
    paths.delete(rec.part.partId);
    rec.part.headId = '';
    if (rec.part.status === 'completed') {
      rec.part.status = 'failed';
      rec.part.error = rec.part.error || 'Rolled back after batch failure';
      reportStatus(rec.part);
    }
  };

  const committedMirrors = [];
  const touchedMainFiles = new Map();
  const pendingCleanupErrors = [];

  try {
    for (const mp of mirroredParts) {
      assertCurrent();
      mp.status = 'running';
      reportStatus(mp);
      const meta = bomById.get(mp.partId);
      const axis = meta?.mirrorAxis || 'x';
      const srcPart = primaryParts.find(p => p.partId === meta.mirrorOf);
      const mpJobs = spec?.jobs?.filter(j => j.partId === mp.partId && allMeshStages.includes(j.stage));
      const wantedStages = mpJobs?.length ? mpJobs.map(j => j.stage) : null;
      const allSrcSteps = (lineages.get(srcPart?.partId) || []).filter(r => allMeshStages.includes(r.stage));
      const srcSteps = wantedStages
        ? wantedStages.map(st => allSrcSteps.find(r => r.stage === st)).filter(Boolean)
        : resume ? allMeshStages.map(stage=>allSrcSteps.findLast(s=>s.stage===stage)).filter(Boolean) : allSrcSteps;
      if (!srcPart || !srcSteps.length || (wantedStages && srcSteps.length !== wantedStages.length)) {
        mp.status = 'failed';
        mp.error = `Missing primary mirror source or stages: ${meta?.mirrorOf}`;
        reportStatus(mp);
        continue;
      }
      const mirroredChain = [];
      let mirrorBranchFolder = '';
      let snapMirrorSelected = null;
      let snapMirrorPlacement = null;
      let writtenMirrorPlacement = null;
      let writtenMirrorSelected = null;
      try {
        const plan = {checkpointId:base.id,partId:mp.partId,partName:mp.partName,parallelPart:true,sequence:srcSteps.map(s=>s.stage)};
        const {folder} = await prepareBranch(dir,mp.runId,plan,base);
        mirrorBranchFolder = folder;
        snapMirrorSelected = await readOptionalFileSnapshot(path.join(folder, 'selected.json'));
        snapMirrorPlacement = await readOptionalFileSnapshot(path.join(folder, 'placement.json'));
        await savePolicy(folder,mp.runId,settings);
        branches.set(mp.runId,folder);
        let parentId = base.id;
        for (const step of srcSteps) {
          assertCurrent();
          startStage(mp,step.stage,parentId);
          const mirrored = await mirror({
            dir, run: mp.runId, sourceId: step.id, partId: mp.partId,
            partName: mp.partName, parentId, axis, policy: settings,
          });
          audited?.add(mirrored.id);
          mirroredChain.push(mirrored);
          parentId = mirrored.id;
        }
        const lastMirrored = mirroredChain.at(-1);
        const srcFolder = branches.get(srcPart.runId) || path.join(dir,`refine-${srcPart.runId}`);
        const reflectedPlacement = mirrorPlacement(await readDraftPlacement(srcFolder), axis);
        await writeCommittedFile(
          path.join(folder, 'placement.json'),
          JSON.stringify(reflectedPlacement, null, 2),
          snapMirrorPlacement,
          res => { writtenMirrorPlacement = res; }
        );
        await writeCommittedFile(
          path.join(folder, 'selected.json'),
          JSON.stringify({
            id: lastMirrored.id, run: mp.runId, stage: lastMirrored.stage, fingerprint: lastMirrored.fingerprint,
            partId: mp.partId, partName: mp.partName, viewId: null,
          }),
          snapMirrorSelected,
          res => { writtenMirrorSelected = res; }
        );
        committedMirrors.push({
          part: mp,
          runId: mp.runId,
          folder,
          entrySelected: {snap: snapMirrorSelected, ...writtenMirrorSelected, unlinkOnWriteFailure: true},
          entryPlacement: {snap: snapMirrorPlacement, ...writtenMirrorPlacement},
          chain: [...mirroredChain],
        });
        lineages.set(mp.partId,mirroredChain);
        paths.set(mp.partId,mirroredChain.map(r=>r.id));
        mp.headId = lastMirrored.id;
        mp.status = 'completed';
        reportStatus(mp);
      } catch (err) {
        if (Array.isArray(err?.cleanupErrors)) pendingCleanupErrors.push(...err.cleanupErrors);
        await rollbackMirrorRecord({
          part: mp,
          runId: mp.runId,
          folder: mirrorBranchFolder,
          entrySelected: writtenMirrorSelected
            ? {snap: snapMirrorSelected, ...writtenMirrorSelected, unlinkOnWriteFailure: true}
            : null,
          entryPlacement: writtenMirrorPlacement
            ? {snap: snapMirrorPlacement, ...writtenMirrorPlacement}
            : null,
          chain: mirroredChain,
        }, pendingCleanupErrors);
        mp.status = 'failed';
        mp.error = String(err?.message || err).slice(0,320);
        reportStatus(mp);
      }
    }
    const failed = parts.filter(p=>p.status!=='completed');
    if (failed.length) throw Error('部件未完成，已阻止拼装 / Assembly blocked: '+failed.map(p=>`${p.partId}: ${p.error}`).join('; ').slice(0,1600));

    assertCurrent();
    const matchesSnap = (cur, snap) => {
      if (cur.exists !== snap.exists) return false;
      if ((cur.commitToken || '') !== (snap.commitToken || '')) return false;
      if ((cur.diskCommitToken || '') !== (snap.diskCommitToken || '')) return false;
      if (!snap.exists) return true;
      if (!cur.bytes.equals(snap.bytes)) return false;
      if (hasReliableInodeStat(snap.stat) || hasReliableInodeStat(cur.stat)) {
        return sameFileStatIdentity(snap.stat, cur.stat);
      }
      // On synthetic ino=0 filesystems, still check timestamps in addition to `commitToken` + `bytes`!
      if (Number.isFinite(snap.stat?.mtimeMs) && Number.isFinite(cur.stat?.mtimeMs) &&
          Math.abs(cur.stat.mtimeMs - snap.stat.mtimeMs) > 0.001) {
        return false;
      }
      if (Number.isFinite(snap.stat?.ctimeMs) && Number.isFinite(cur.stat?.ctimeMs) &&
          Math.abs(cur.stat.ctimeMs - snap.stat.ctimeMs) > 0.001) {
        return false;
      }
      if (Number.isFinite(snap.stat?.birthtimeMs) && Number.isFinite(cur.stat?.birthtimeMs) &&
          Math.abs(cur.stat.birthtimeMs - snap.stat.birthtimeMs) > 0.001) {
        return false;
      }
      return true;
    };

    const verifySharedBaselineUnchanged = async () => {
      const latestChoice = await readSelection(draftDir);
      if (latestChoice?.id !== base.id || latestChoice?.run !== choice.run ||
          JSON.stringify(latestChoice?.pathIds ?? null) !== JSON.stringify(choice.pathIds ?? null)) {
        throw Error('Shared input changed while building parts');
      }
      if (!matchesSnap(await readOptionalFileSnapshot(draftSelectedFile), snapDraftSelected)) {
        throw Error('Shared input changed while building parts');
      }
      if (spec && snapDraftBranch && !matchesSnap(await readOptionalFileSnapshot(draftBranchFile), snapDraftBranch)) {
        throw Error('Shared input changed while building parts');
      }
      if (assemble && snapJoinRun && !matchesSnap(await readOptionalFileSnapshot(joinRunFile), snapJoinRun)) {
        throw Error('Shared input changed while building parts');
      }
      if (assemble && !spec && snapJoinMain && !matchesSnap(await readOptionalFileSnapshot(joinMainFile), snapJoinMain)) {
        throw Error('Shared input changed while building parts');
      }
      if ((await checkpoint(dir,base.id)).sha256 !== base.sha256) {
        throw Error('Shared input changed while building parts');
      }
    };
    await verifySharedBaselineUnchanged();

    let merged = null;
    if (spec) {
      // If a replay BOM newly converted a historical part to mirrorOf, drop its obsolete 2D jobs
      // so the replay cursor aligns 1:1 with the derived 3D mirrored chain.
      if (mirroredParts.length && Array.isArray(spec.jobs)) {
        const mirroredIds = new Set(mirroredParts.map(p => p.partId));
        spec.jobs = spec.jobs.filter(j => !mirroredIds.has(j.partId) || allMeshStages.includes(j.stage));
        spec.sequence = spec.jobs.map(j => j.stage);
      }
      // The historical replay cursor is serialized in the original route order,
      // never completion order. The per-part parents still point at the shared base.
      const pathIds = [...choice.pathIds,...ids.flatMap(id=>paths.get(id))];
      merged = {...choice,pathIds,id:pathIds.at(-1)};
      spec.parallelRuns = parts.map(({partId,runId})=>({partId,runId}));
      const {asset} = await refinementProgress(spec,run,merged,id=>checkpoint(dir,id));
      Object.assign(merged,{stage:asset.stage,partId:asset.partId,partName:asset.partName,viewId:asset.viewId,fingerprint:asset.fingerprint});
    }
    const seeded = (assemble && !spec)
      ? await Promise.all(parts.map(async ({partId,headId,runId}) => {
          const folder = branches.get(runId) || path.join(dir,`refine-${runId}`);
          return {partId,id:headId,...(await readDraftPlacement(folder))};
        }))
      : null;

    const commitLockTargets = [
      draftSelectedFile,
      ...(spec ? [draftBranchFile] : []),
      ...(assemble ? [joinRunFile, ...(!spec ? [joinMainFile] : [])] : []),
    ];
    await withWorkspaceCheckpointLock(dir, async () => {
      await withOrderedFileWriteLocks(commitLockTargets, async () => {
        // Re-check cancellation AND re-verify ALL target baselines (`selected.json`, `branch.json`,
        // `join-<run>.json`, `join.json`) inside the acquired lock set right before publication (`Round 49 P2-04` & `P1-02`)!
        assertCurrent();
        await verifySharedBaselineUnchanged();
        assertCurrent();
        if (spec) {
          await writeCommittedFile(draftBranchFile, JSON.stringify(spec), snapDraftBranch, res => {
            touchedMainFiles.set(draftBranchFile, {snap: snapDraftBranch, ...res});
          });
          await writeCommittedFile(draftSelectedFile, JSON.stringify(merged), snapDraftSelected, res => {
            touchedMainFiles.set(draftSelectedFile, {snap: snapDraftSelected, ...res, unlinkOnWriteFailure: true});
          });
        }
        if (assemble) {
          await writeCommittedFile(joinRunFile, JSON.stringify(parts.map(({partId, headId}) => ({partId, headId}))), snapJoinRun, res => {
            touchedMainFiles.set(joinRunFile, {snap: snapJoinRun, ...res});
          });
          if (!spec) {
            await writeCommittedFile(joinMainFile, JSON.stringify({parts: seeded}, null, 2), snapJoinMain, res => {
              touchedMainFiles.set(joinMainFile, {snap: snapJoinMain, ...res});
            });
          }
        }
      });
    });
    return {...batch,assemble};
  } catch (err) {
    if (spec && origSpecSnapshot) {
      for (const k of Object.keys(spec)) delete spec[k];
      Object.assign(spec, origSpecSnapshot);
    }
    const allBatchMirrorIds = committedMirrors.flatMap(cm => cm.chain.map(m => m.id));
    let coordinatedRollback = false;
    try {
      await withWorkspaceCheckpointLock(dir, async () => {
        coordinatedRollback = true;
        for (const [fp, entry] of [...touchedMainFiles.entries()].reverse()) {
          await restoreFileSnapshot(fp, entry, pendingCleanupErrors);
        }
        for (const cm of [...committedMirrors].reverse()) {
          await rollbackMirrorRecord(cm, pendingCleanupErrors, {candidateIds: allBatchMirrorIds, workspaceLocked: true});
        }
      }, {timeoutMs: 1000});
    } catch (coordErr) {
      pendingCleanupErrors.push(coordErr);
      if (!coordinatedRollback) {
        for (const [fp, entry] of [...touchedMainFiles.entries()].reverse()) {
          await restoreFileSnapshot(fp, entry, pendingCleanupErrors);
        }
      }
    }
    if (committedMirrors.length) onState(batch);
    attachCleanupErrors(err, pendingCleanupErrors);
    throw err;
  }
}

// Master scheduling. State mutations run inside the caller's project transaction.
// Each dependency is an immutable stage head, never the moving batch revision.
export const stageKey=bindingKey;
const bound=boundHead;
const accepted = (s,id,stage)=>bound(s,id,stage)?.passed;
function sourceDigest(s,job) {
  return digest([s.inputVersion,s.planId,s.activeBomId,job.partId,job.stage,job.kind,
    job.dependencies.map(k=>s.bindings[k] ?? null),s.bindings[stageKey(job.partId,job.stage)] ?? null]);
}

// Earlier workspaces pinned rejected part views under heldView.
export const heldPartPin=branch=>branch?.heldPart??branch?.heldView;

// An immutable mirror of the same source and axis would reproduce a
// rejected mesh. A new source binding, a revised BOM or a missing review
// has a different path. Never transfer the source's approval to a mirror.
export function matchingMirrorAudit(s,part,stage) {
  if (!part?.mirrorOf) return;
  stage??=s.plan.routes[part.id]?.find(k=>!accepted(s,part.id,k));
  const head=stage && bound(s,part.id,stage);
  if (!head) return;
  const evidence=s.details?.[head.id]?.receipt;
  const source=bound(s,part.mirrorOf,stage);
  if (evidence?.mirroredFrom) {
    if (evidence.mirrorAxis===(part.mirrorAxis??'x') && evidence.mirroredFrom===source?.id)
      return s.audits[head.id];
    return;
  }
  // Earlier receipts omitted the mirror fields. Only suppress a repeat
  // when the audited rejection pins this exact BOM (including the axis)
  // and the exact same approved source. Never infer a pass or a missing review.
  const proof=s.bindingProofs?.[head.id];
  if (s.audits[head.id]==='failed' && s.auditRefs?.[head.id] && source?.passed &&
      proof?.origin===s.activeBomId && proof?.baseHash && proof.baseHash===s.heads[s.activeBomId]?.digest &&
      proof.refs?.some(([id,k,ref,hash])=>id===part.mirrorOf && k===stage && ref===source.id && hash===source.digest))
    return 'failed';
}

// Ties keep BOM order. Prioritize independent reviews, then branches that
// unlock more instances. One minute of active waiting offsets one dependency.
function jobOrder(s) {
  const fanout=new Map();
  for (const {id,mirrorOf} of s.bom.parts)
    if (mirrorOf && s.plan.partIds.includes(id)) fanout.set(mirrorOf,(fanout.get(mirrorOf)??0)+1);
  const rank=j=>(j.readyActiveMs??0)-60000*(fanout.get(j.partId)??0);
  return (a,b)=>Number(b.kind==='audit_only')-Number(a.kind==='audit_only') || rank(a)-rank(b);
}

export function nextQueuedJob(s,op) {
  if (!op.pipeline || op.until!=='next_milestone') return op.jobs.find(j=>j.status==='queued');
  // Do not mutate history. The controller uses the tail of op.jobs to check
  // newly added tickets before any of them can be dispatched.
  return op.jobs.filter(j=>j.status==='queued').sort(jobOrder(s))[0];
}

// Only conclusive, part-local failures may free a slot. Uncertain sends,
// integrity errors, task budgets and approval gates retain their normal stop.
export function localPartFailure(job,code=job.errorCode) {
  return !!job.partId && ['part_design','part_views','clay','coloring','material'].includes(job.stage) &&
    (['QUALITY_FAILED','NO_PROGRESS','TIMEOUT','WORKER_FAILED','AUDIT_INVALID','AUDIT_MISSING'].includes(code) ||
      job.localFault===code && ['INTERNAL','PROVIDER_UNAVAILABLE','RUNTIME_INCOMPATIBLE'].includes(code) ||
      code==='BUDGET_EXHAUSTED' && job.budgetIssue==='stage');
}

export function compileJobs(s,op,{uuid:allocate=randomUUID,estimateJob=()=>({}),wholeRoles=wholeViewOrder}={}) {
  guard(s.bom.parts.every(p=>p.surfaceType),'ROUTE_INVALID');
  const jobs=[];
  function enqueue(partId,stage,dependencies,mirrorOf=null) {
    const prior=bound(s,partId,stage);
    const audit=prior && s.audits[prior.id]==='missing';
    const kind=audit ? 'audit_only' : mirrorOf ? 'mirror' : 'produce';
    if (!dependencies.every(k=>s.heads[s.bindings[k]]?.passed)) return;
    const job={jobId:allocate(),operationId:op.operationId,epoch:s.epoch,stage,partId,kind,
      dependencies,mirrorOf,sourceId:audit ? prior.id : s.bindings[dependencies.at(-1)] ?? s.activeBomId,status:'queued'};
    if (op.pipeline && op.until==='next_milestone') job.readyActiveMs=s.meter.used.activeMs;
    if (stage==='whole_views') job.roles=[...wholeRoles];
    const edit=s.stageEdits?.[stageKey(partId,stage)];
    if (stage==='clay' && kind==='produce' && edit?.geometryEdits) job.geometryEdit=edit;
    job.baseDigest=sourceDigest(s,job);
    job.upperBound=estimateJob(job);
    guard(job.upperBound,'BUDGET_EXHAUSTED');
    jobs.push(job);
  }
  const whole=s.plan.wholeViews==='required';
  // A source can be ready for coloring while its mirror still needs clay.
  // Keep every branch on the earliest unfinished stage until it is reviewed.
  const reviewStage=s.policy?.confirmEachStage===true && orderedStages.find(stage=>
    s.plan.partIds.some(id=>s.plan.routes[id].includes(stage) && !accepted(s,id,stage)));
  if (whole && !accepted(s,null,'whole_views')) enqueue(null,'whole_views',[]);
  else if (op.phase==='join') enqueue(null,'assembly',s.plan.partIds.map(id=>stageKey(id,s.plan.routes[id].at(-1))));
  else if (op.phase==='final') enqueue(null,'final',[s.plan.partIds.length>1 ? stageKey(null,'assembly') :
    stageKey(s.plan.partIds[0],s.plan.routes[s.plan.partIds[0]].at(-1))]);
  else for (const id of op.partIds) {
    const route=s.plan.routes[id], i=route.findIndex(stage=>!accepted(s,id,stage));
    if (i<0 || reviewStage && route[i]!==reviewStage) continue;
    // A hold leaves the actual binding and its failed audit untouched.
    if (heldPartPin(s.branches?.[stageKey(id,route[i])])) continue;
    const deps=i ? [stageKey(id,route[i-1])] : whole ? [stageKey(null,'whole_views')] : [];
    const part=s.bom.parts.find(p=>p.id===id),mirror=part.mirrorOf;
    if (mirror && matchingMirrorAudit(s,part,route[i])==='failed') continue;
    if (mirror) deps.push(stageKey(mirror,route[i]));
    enqueue(id,route[i],deps,mirror);
  }
  jobs.sort(op.pipeline && op.until==='next_milestone'?jobOrder(s):
    (a,b)=>Number(b.kind==='audit_only')-Number(a.kind==='audit_only'));
  // In an automatic build each requested part can have a different next
  // stage. Manual single-stage work and confirmation gates remain in lockstep.
  return op.pipeline ? jobs : jobs.filter(j=>op.until!=='one_stage' || j.stage===jobs[0].stage && j.kind===jobs[0].kind);
}

// Recompute readiness against committed heads after *each* settlement. A
// rejected part waits for a decision. Its siblings can still use their grant.
export function refillPartJobs(s,op,schedule) {
  if (!op.pipeline || op.until!=='next_milestone' || op.closed || op.unknown || op.phase ||
      s.state!=='RUNNING' || s.pauseMode || s.userGate || s.inputApproval || s.inputDigest!==s.observedDigest ||
      op.epoch!==s.epoch || op.operationId!==s.activeOperationId || s.policy?.confirmEachStage || s.forkScope) return;
  const busy=new Set(op.jobs.filter(j=>j.status!=='succeeded').map(j=>j.partId));
  const room=op.grantedJobs-op.claimed-op.jobs.filter(j=>j.status==='queued').length;
  if (room<=0) return;
  const partIds=op.partIds.filter(id=>!busy.has(id));
  if (!partIds.length) return;
  const ready=compileJobs(s,{...op,partIds},schedule).filter(j=>j.partId && !tripoStages.includes(j.stage));
  op.jobs.push(...ready.slice(0,room));
}

function lookup(s,token,status) {
  const op=s.operations[s.activeOperationId];
  guard(s.epoch===token.epoch,'STALE_EPOCH');
  guard(op && op.operationId===token.operationId && op.epoch===s.epoch,'INVALID_STATE');
  const job=op.jobs.find(j=>j.jobId===token.jobId);
  guard(job && job.status===status && job.baseDigest===token.baseDigest && sourceDigest(s,job)===token.baseDigest,'LINEAGE_INVALID');
  return {op,job};
}
// Explicit stage and task budgets remain cumulative. Reviewed view defects
// have independent counters while their direction remains rejected.
export function stageAttempts(s,{partId,stage,kind},settings=s.settings,stageLimit=Infinity) {
  const key=stageKey(partId,stage)+(kind==='audit_only'?':audit':'');
  const used=s.meter.used.attempts[key]??0;
  const limit=s.meter.continuous || usesViewIssueLimit(s,stage,s.meter.limit,settings)
    ? stageLimit : Math.min(s.meter.limit.maxAttemptsPerStage,settings?.maxIterations??Infinity,stageLimit);
  return {key,used,limit};
}

export function claimJob(s,token,{settings={},availableSlots=8,stageLimit=Infinity,now=performance.now()}={}) {
  const {op,job}=lookup(s,token,'queued');
  guard(s.state==='RUNNING' && !op.closed && op.claimed<op.grantedJobs,'INVALID_STATE');
  guard(job.dependencies.every(k=>s.heads[s.bindings[k]]?.passed),'LINEAGE_INVALID');
  const {used,limit}=s.meter;
  guard(used.parallel<effectiveParallel(limit,settings,8) && availableSlots>0,'BUSY');
  const {key,used:attempts,limit:cap}=stageAttempts(s,job,settings,stageLimit);
  guard(attempts<cap,'BUDGET_EXHAUSTED','stage_attempts');
  guard(remainingQuota(s.meter,'activeMs')>0 && remainingQuota(s.meter,'jobs')>0,'BUDGET_EXHAUSTED');
  reserveBudget(s,job.jobId,job.upperBound);
  debit(s,{jobs:1,parallel:1});
  used.attempts[key]=attempts+1;
  // One ledger claim must correspond to one round, even if the front or a
  // local projection check fails. The next claim can reuse its pinned draft.
  if (job.stage==='whole_views' && job.kind==='produce') job.viewRepairLimit=0;
  op.state='running';
  op.claimed++;
  job.status='running';
  activeTime(s,Math.floor(now),job.jobId,true);
  return structuredClone(job);
}

// Only the selected host implementation receives the ticket. No stage loop here.
export async function executeOneStage(job,executors,context={}) {
  guard(job.status==='running','INVALID_STATE');
  const execute=executors[job.kind];
  try {
    guard(typeof execute==='function','WORKER_FAILED');
    return await execute(structuredClone(job),context) || {ok:false,code:'NO_PROGRESS'};
  } catch (error) {
    return {ok:false,code:publicError(error).code,unknown:error.code==='OUTCOME_UNKNOWN',
      ...(error.code==='BUDGET_EXHAUSTED' && error.field==='image_api' && {budgetIssue:'image'})};
  }
}

// Reviewers can alternate between two defects on a single rejected face.
// Keep its history until that face passes, counting each issue once per audit.
// viewIssueKeys returns a role and a digest, never the review text.
export function viewRejectionCounts(previous,keys,preserveRoles=[]) {
  const role=key=>key.split(':',1)[0];
  const rejected=new Set([...keys.map(role),...preserveRoles]);
  const counts=Object.fromEntries(Object.entries(previous??{}).filter(([key])=>rejected.has(role(key))));
  for (const key of keys) counts[key]=(previous?.[key]??0)+1;
  return counts;
}

export function observeProgress(s,job,result) {
  const key=stageKey(job.partId,job.stage);
  const g=s.progress[key] ??= {partId:job.partId,stage:job.stage,seen:[],best:null,stale:0,jobIds:[],tried:[]};
  if (g.jobIds.includes(job.jobId)) return g;
  g.jobIds.push(job.jobId);
  const {score,missing}=result, fingerprint=result.fingerprint ?? result.head?.digest;
  const fresh=fingerprint && !g.seen.includes(fingerprint), best=g.best;
  // Keep per-defect history across strategy revisions. Isolated forks
  // and a user's edit of an approved checkpoint have their own scope.
  const partSet=job.stage==='part_views' && !s.forkScope && (s.policy?.autoAdvance || s.policy?.automaticProduction) &&
    (!s.stageEdits?.[key] || s.stageEdits[key].auditRedraw || best?.blockedViews);
  const setVeto=(job.stage==='whole_views' || partSet) && job.kind==='audit_only' && !result.advanced &&
    (result.hardVeto || result.head?.hardVeto) && !Number.isFinite(score);
  let blockedViews,issueStale;
  if (setVeto) {
    const roles=partSet ? ['front','left','right','back'] : job.roles??wholeViewOrder;
    const quality=result.detail?.quality;
    const affected=result.repairs?.length ? result.repairs.map(d=>d.role) : quality?.repairViews??[];
    blockedViews=new Set(affected.filter(role=>roles.includes(role))).size || roles.length;
    const repairs=result.repairs?.length ? result.repairs :
      affected.map(role=>({role,area:quality?.issues?.length===1?quality.issues[0]:undefined}));
    const keys=viewIssueKeys(repairs,roles);
    g.issueCounts=viewRejectionCounts(g.issueCounts,keys);
    // A new issue does not inherit the count of an older, unreported one.
    issueStale=Math.max(1,...keys.map(key=>g.issueCounts[key]))-1;
  } else if (g.issueCounts) {
    delete g.issueCounts;
  }
  const gain=fresh && (setVeto ? blockedViews<(best?.blockedViews??Infinity) :
    !best || !Number.isFinite(score) || !Number.isFinite(best.score) ||
    score>best.score+0.1 || (missing!=null && missing<(best.missing ?? Infinity)-0.5));
  if (fresh) g.seen.push(fingerprint);
  if (gain) g.best={fingerprint,score:Number.isFinite(score)?score:null,missing:Number.isFinite(missing)?missing:null,
    ...(setVeto && {blockedViews})};
  if (result.advanced && g.best?.blockedViews) delete g.best.blockedViews;
  g.stale=setVeto ? issueStale :
    gain || result.advanced ? 0 : g.stale+1;
  return g;
}

export function settleJob(s,token,result,{now=performance.now(),workerTrack,localFault,paintOnly=false}={}) {
  const {op,job}=lookup(s,token,'running');
  const head=result.head, audit=job.kind==='audit_only';
  let code=result.unknown ? 'OUTCOME_UNKNOWN' : !result.ok ? result.code || 'WORKER_FAILED' : null;
  if (!code && (!head || !matchesDefinition('uuid',head.id) || !matchesDefinition('hash',head.digest) ||
    head.stage!==job.stage || (head.partId ?? null)!==job.partId || typeof head.passed!=='boolean' ||
    (audit ? head.id!==job.sourceId || head.digest!==s.heads[job.sourceId]?.digest : !!s.heads[head.id]) ||
    (job.kind==='mirror' && result.mirroredFrom!==job.sourceId))) code='LINEAGE_INVALID';
  if (!code && audit && result.missingAudit) code='AUDIT_MISSING';
  if (!code && job.stage==='whole_views' && head.passed && !result.missingAudit &&
      (job.roles??wholeViewOrder).some(role=>!result.views?.some(v=>v.role===role))) code='QUALITY_FAILED';
  const excess=settleWorkerBudget(s,job.jobId,result.usage || {},code==='OUTCOME_UNKNOWN');
  // A CLI builder reports its cumulative token count only after the turn.
  // The ledger has already charged the full amount. Only the per-job token
  // estimate is optional, never the task cap or another worker's reservation.
  if (excess && s.meter.tokenBudgetCheck===false && workerTrack==='cli' && job.kind==='produce' && job.upperBound?.tokens>0 &&
      code!=='OUTCOME_UNKNOWN' && excess.tokens>0 && Object.keys(excess).length===1 &&
      remainingQuota(s.meter,'tokens')>=0) {
    job.observedTokenOverrun=excess.tokens;
  } else if (excess) {
    job.budgetOverrun=excess;
    if (code!=='OUTCOME_UNKNOWN') code='BUDGET_EXHAUSTED';
  }
  s.meter.used.parallel--;
  activeTime(s,Math.floor(now),job.jobId,false);
  const key=stageKey(job.partId,job.stage);
  if (!code) {
    const passed=head.passed && !result.missingAudit;
    s.heads[head.id]={id:head.id,digest:head.digest,stage:job.stage,...(job.partId && {partId:job.partId}),passed};
    s.audits[head.id]=result.missingAudit ? 'missing' : passed ? 'passed' : 'failed';
    s.bindings[key]=head.id;
    if (passed) s.selected[job.partId || 'root']=head.id;
    if (!op.headIds.includes(head.id)) op.headIds.push(head.id);
    job.headId=head.id;
    if (!result.missingAudit) {
      const group=observeProgress(s,job,{...result,advanced:passed});
      if (!passed) code=group.stale>=2 ? 'NO_PROGRESS' : 'QUALITY_FAILED';
      if (group.stale>=2) { job.stale=group.stale; group.blocked=true; }
    }
    if (job.stage==='whole_views' && passed) {
      op.wholeViews={kind:'WHOLE_VIEWS_READY',bomId:s.activeBomId,viewId:head.id,
        views:result.views || [],required:job.roles??result.required??wholeViewOrder,
        conflicts:result.conflicts || [],rulerDigest:result.rulerDigest ?? null};
      const v=op.wholeViews;
      v.missing=v.required.filter(role=>!v.views.some(x=>x.role===role));
      v.gatePassed=!v.missing.length && !v.conflicts.length && result.gatePassed!==false;
      op.closed=true;
    }
  }
  if (code) {
    // Only the host may classify a settled local CLI fault. A quota or
    // integrity failure during settlement must still close the batch.
    if (op.pipeline && code===localFault) job.localFault=code;
    const localRejection=op.pipeline && localPartFailure(job,code);
    // An in-flight paint result is still rejected. Let the same grant
    // finish unrelated upstream work before handing off INPUT_CHANGED.
    if (!localRejection && !(op.pipeline && paintOnly && code==='INPUT_CHANGED')) op.closed=true;
    job.errorCode=code;
    if (code==='BUDGET_EXHAUSTED' && (result.budgetIssue==='job' || job.budgetOverrun)) {
      job.budgetIssue='job';
      s.pauseMode??='drain';
    } else if (code==='BUDGET_EXHAUSTED' && result.budgetIssue==='image' && s.meter.imageApi) {
      job.budgetIssue='image';
      s.pauseMode??='drain';
    }
    if (code==='OUTCOME_UNKNOWN') op.unknown=true;
    if (tripoStages.includes(job.stage) && !audit && job.kind==='produce') op.tripo={
      kind:'TRIPO_BLOCKED',partId:job.partId,stage:job.stage,sourceId:job.sourceId,
      step:job.stage==='tripo_mesh'?'generate':'retexture',login:'unknown',effectId:null,
      requestDigest:job.baseDigest,receipt:op.unknown?'unknown':'not_sent',createdOpId:null,
      modelId:null,mayCharge:!!op.unknown,canResume:false,...result.tripo,
    };
  }
  job.status=code?'failed':'succeeded';
  return job;
}

// No other lane can claim between the failure and this handoff.
export function evaluateMilestone(s,op,options={}) {
  if (op.jobs.some(j=>j.status==='running')) return null;
  if (!op.closed && op.claimed<op.grantedJobs && op.jobs.some(j=>j.status==='queued')) return null;
  const failed=op.jobs.filter(j=>j.status==='failed');
  const ids=rows=>[...new Set(rows.map(j=>j.partId).filter(Boolean))];
  const succeeded=ids(op.jobs.filter(j=>j.status==='succeeded' &&
    (!op.pipeline || !failed.some(f=>f.partId===j.partId))));
  const heads=op.headIds.map(id=>s.heads[id]);
  let evidence;
  if (op.tripo) evidence=op.tripo;
  else if (failed.some(j=>!j.stale)) evidence={
    kind:'BATCH_EXCEPTION',succeeded,failed:ids(failed),unstarted:ids(op.jobs.filter(j=>j.status==='queued')),
    reusable:succeeded,heads,comparisons:op.comparisons || [],options:['revise','advance','pause'],
  };
  else if (failed.length) {
    const worst=failed.sort((a,b)=>b.stale-a.stale)[0];
    const g=s.progress[stageKey(worst.partId,worst.stage)];
    evidence={kind:'STALE',stale:worst.stale,candidates:Object.values(s.heads).filter(h=>h.stage===g.stage && (h.partId??null)===g.partId),
      comparisons:op.comparisons || [],tried:g.tried,options:['revise','select','pause']};
    if (worst.stage==='whole_views' && worst.kind==='audit_only' && g.best?.blockedViews)
      evidence.wholeViewStall=true;
  } else if (op.wholeViews) evidence=op.wholeViews;
  // Draining closes the queue, but a running audit can still finish a stage.
  // Preserve its handoff for resume without accepting drafts or dispatching work.
  else if (!op.closed || s.pauseMode==='drain' && heads.length && heads.every(h=>h.passed)) {
    const complete=s.plan.partIds.every(id=>s.plan.routes[id].every(stage=>accepted(s,id,stage)));
    if (complete && s.target!=='whole_views') {
      const components=s.plan.partIds.map(id=>{
        const p=s.bom.parts.find(p=>p.id===id),head=bound(s,id,s.plan.routes[id].at(-1));
        return {partId:id,name:p.name,head,source:head.stage,placement:bomPartGeometry(p,s.bom.parts).placement ?? {position:[0,0,0]},
          ...(p.mirrorOf && {mirrorOf:p.mirrorOf}),faces:0,quadRatio:null};
      });
      const single=components.length===1,assembly=bound(s,null,'assembly'),final=bound(s,null,'final');
      const source=single ? components[0].head : assembly;
      const base={kind:'DELIVERY_READY',components,target:s.target,scope:single?'single':
        components.length===s.bom.parts.length?'whole':'partial',renders:[],faces:null,quadRatio:null,defects:[],pending:[],checks:[]};
      if (!single && !assembly?.passed && ['assembly','final'].includes(s.target)) {
        evidence={...base,phase:'join',expectedPartIds:s.plan.partIds,joinDigest:digest(components)};
      } else if (s.target==='final' && !final?.passed) evidence={...base,phase:'final',source};
      else evidence={...base,phase:'publish',candidate:final || source || components[0].head,projectDigest:options.projectDigest ?? s.inputDigest};
    } else if (s.policy?.confirmEachStage===true && heads[0]?.partId) {
      // Production, its independent audit and dependent mirrors can settle in
      // different operations. Show one card with all accepted heads in plan order.
      const stage=heads[0].stage;
      const affected=s.plan.partIds.filter(id=>s.plan.routes[id].includes(stage));
      const reviewed=affected.map(id=>bound(s,id,stage));
      if (reviewed.every(h=>h?.passed)) evidence={kind:'STAGE_READY',stage,affected,heads:reviewed};
    } else if (!op.pipeline && !op.closed && op.until==='next_milestone' && op.claimed<op.grantedJobs) {
      const next=compileJobs(s,op,options);
      if (next.length) { op.jobs.push(...next); return null; }
    }
  }
  op.closed=true;
  op.state=op.unknown?'unknown':failed.length?'failed':s.pauseMode?'cancelled':'succeeded';
  if (failed.length) op.errorCode=failed[0].errorCode;
  s.activeOperationId=null;
  // A sibling may have improved or failed for a different reason in this
  // batch. Keep its evidence and pause once, after every active job settles.
  const partViewStalls=ids(failed.filter(j=>j.stage==='part_views' && j.kind==='audit_only' &&
    j.stale>=2 && s.progress[stageKey(j.partId,j.stage)]?.best?.blockedViews));
  if (partViewStalls.length) evidence.partViewStalls=partViewStalls;
  if (evidence?.wholeViewStall || !options.deferPartFailures &&
      (partViewStalls.length || failed.some(j=>j.stale>=4))) s.pauseMode??='drain';
  s.state=op.unknown?'RECOVERING':s.pauseMode?'PAUSED':evidence?'DECISION':'READY';
  return {evidence,reasons:[...new Set(failed.map(j=>j.errorCode))]};
}
