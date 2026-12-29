// Read-only history, not checkpoint verification: polling must never load FBX or texture data.
import fs, {constants} from 'node:fs/promises';
import path from 'node:path';
import {createHash} from 'node:crypto';
import {checkFBX,zipStoreBytes} from '../public/mgem-project.mjs';
import {
  compareQuality,
  computeGateTrustedHashAndDigestsFromDisk,
  createQualityCache,
  parseJsonWithBom,
  resolveQuality,
  stageAuditStatus,
  validateCommittedGateSchema,
} from '../scripts/agent-quality.mjs';
import {digest,guard} from '../scripts/master-schema.mjs';
import {allMeshStages,tripoStages,assertBindingProof,assertLocalClaySource,bindingKey,boundHead} from '../scripts/agent-route.mjs';
import {isRolledBackCheckpoint,readRolledBackSet} from '../scripts/agent-artifacts.mjs';
import {modelSettings,normalizeTopologyStats,topologies} from '../public/agent-model-settings.mjs';

const UUID = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i;
const INSPECTION = /^inspection-[a-zA-Z0-9_-]{1,48}$/;
const views = ['front','iso','back','left','right','top','bottom','side'];
const extraViews = ['iso_back','underside'];
const referenceNames = ['design','front','left','right','back','top','bottom','iso'].map(v=>`ref_${v}.png`);
const images = [...referenceNames,'local_comparison.png','critic_sheet.png', ...Array.from({length:6}, (_,i)=>`part_review_${i+1}.png`),
  ...views.map(v=>`geometry/${v}.png`), ...views.map(v=>`render_${v}.png`),
  ...['clay','coloring','material'].map(s=>`${s}_audit_board.png`),
  ...extraViews.map(v=>`geometry/${v}.png`), ...extraViews.map(v=>`render_${v}.png`), 'view_gate_board.png', 'rulers.png'];
const MAX_STEPS = 64, MB = 1024 * 1024;
const uuid = id => typeof id === 'string' && UUID.test(id);
const list = x => Array.isArray(x) ? x : [];
const number = x => Number.isFinite(x) ? x : null;
// CLI warnings can contain full paths from Blender/Python exceptions.
const text = x => typeof x === 'string' ? x.slice(0,256).replace(/(?:[a-z]:[\\/]|\\\\|(?<!\w)\/)[^\r\n]*/gi,'[path]') : '';

const meshStages = [...allMeshStages,'assembly','final','lowpoly'];

async function directory(dir) {
  return (await fs.lstat(dir).catch(()=>null))?.isDirectory(); // no junctions or symlinks
}

async function verifyGateRulersBundle(gateDir, preloadedGate = undefined, preloadedRulers = undefined) {
  const invalidMarker = await fs.lstat(path.join(gateDir, '.rulers-invalid'))
    .then(() => true, e => e?.code !== 'ENOENT');
  if (invalidMarker) return {usable: false, gate: null, rulers: null};
  const gate = preloadedGate !== undefined ? preloadedGate : (await json(gateDir, 'view_gate.json', 256 * 1024)).value;
  const gateSchema = validateCommittedGateSchema(gate);
  if (!gateSchema.ok) {
    return {usable: false, gate: null, rulers: null};
  }
  let liveGateHashInfo = null;
  if (gateSchema.gateTrustedHash) {
    liveGateHashInfo = await computeGateTrustedHashAndDigestsFromDisk(gateDir, gate);
    if (!liveGateHashInfo || liveGateHashInfo.computedTrustedHash !== gateSchema.gateTrustedHash.toLowerCase()) {
      return {usable: false, gate: null, rulers: null};
    }
  }
  const trustedOrtho = gateSchema.committedTrustedViews.filter(v => typeof v === 'string' && v !== 'iso');
  if (!trustedOrtho.length) return {usable: false, gate, rulers: null};
  // Disconnected-interval 21-layer manifests on complex silhouettes exceed 128 KiB (e.g. ~135 KiB at 160x160);
  // allow up to 2 MiB bounded manifest reads (`Round 51 P2-04`)!
  const rulers = preloadedRulers !== undefined ? preloadedRulers : (await json(gateDir, 'rulers.json', 2 * MB)).value;
  if (!rulers || typeof rulers !== 'object' || rulers.ok !== true) {
    return {usable: false, gate, rulers: null};
  }
  const gateRev = Number(gate.gate_revision || 0);
  const rulersRev = Number(rulers.gate_revision || 0);
  if (gateRev !== rulersRev) {
    return {usable: false, gate, rulers: null};
  }
  const gateHash = typeof gate.trusted_hash === 'string' ? gate.trusted_hash : '';
  const rulersHash = typeof rulers.trusted_hash === 'string' ? rulers.trusted_hash : '';
  if (gateHash !== rulersHash) {
    return {usable: false, gate, rulers: null};
  }
  if (liveGateHashInfo) {
    if (!rulers.views || typeof rulers.views !== 'object' || Array.isArray(rulers.views)) {
      return {usable: false, gate, rulers: null};
    }
    for (const tv of trustedOrtho) {
      const rSha = typeof rulers.views[tv]?.sha256 === 'string' ? rulers.views[tv].sha256.toLowerCase() : '';
      if (!/^[a-f0-9]{64}$/.test(rSha) || rSha !== liveGateHashInfo.alignedDigests.get(tv)) {
        return {usable: false, gate, rulers: null};
      }
    }
  }
  // Require complete `trusted_views` and `rulers_png_sha256` bindings (`Round 51 P2-03`)!
  if (!Array.isArray(rulers.trusted_views) || !rulers.trusted_views.length) {
    return {usable: false, gate, rulers: null};
  }
  const trustedSet = new Set(trustedOrtho);
  if (new Set(rulers.trusted_views).size !== rulers.trusted_views.length ||
      rulers.trusted_views.some(v => typeof v !== 'string' || !trustedSet.has(v)) ||
      trustedOrtho.some(v => !rulers.trusted_views.includes(v))) {
    return {usable: false, gate, rulers: null};
  }
  if (typeof rulers.rulers_png_sha256 !== 'string' || !/^[a-f0-9]{64}$/i.test(rulers.rulers_png_sha256)) {
    return {usable: false, gate, rulers: null};
  }
  try {
    const {data: pngBytes} = await readFile(path.join(gateDir, 'rulers.png'), 16 * MB);
    if (createHash('sha256').update(pngBytes).digest('hex') !== rulers.rulers_png_sha256.toLowerCase()) {
      return {usable: false, gate, rulers: null};
    }
  } catch {
    return {usable: false, gate, rulers: null};
  }
  return {usable: true, gate, rulers};
}

async function areGateRulersUsable(gateDir, preloadedGate = undefined) {
  return (await verifyGateRulersBundle(gateDir, preloadedGate)).usable;
}
// before reading. Use an explicit length even if a writer is appending concurrently.
async function readFile(file, limit, tail = false) {
  const stat = await fs.lstat(file);
  if (!stat.isFile() || stat.nlink !== 1 || (!tail && stat.size > limit)) throw Error('Invalid trace file');
  const handle = await fs.open(file, constants.O_RDONLY | (constants.O_NOFOLLOW || 0));
  try {
    const opened = await handle.stat();
    // On Windows Electron's libuv may report dev=0 for lstat, but fstat
    // supplies the real volume serial. Keep the inode and link checks in both cases.
    const unknownDevice = process.platform === 'win32' && stat.dev === 0;
    if ((!unknownDevice && opened.dev !== stat.dev) || opened.ino !== stat.ino || opened.nlink !== 1) throw Error('Changed trace file');
    const size = Math.min(limit,stat.size), data = Buffer.alloc(size);
    for (let offset = 0; offset < size;) {
      const {bytesRead} = await handle.read(data,offset,size-offset,stat.size-size+offset);
      if (!bytesRead) throw Error('Incomplete trace file');
      offset += bytesRead;
    }
    return {data, truncated:stat.size > size, mtime:stat.mtime};
  } finally { await handle.close(); }
}

async function json(dir, name, limit = 256 * 1024) {
  try {
    const {data,mtime} = await readFile(path.join(dir,name),limit);
    return {value:parseJsonWithBom(data),mtime};
  } catch { return {}; } // missing, oversized or not finished yet
}

async function logTail(dir,name) {
  const log = await readFile(path.join(dir,name),MB,true).catch(()=>null);
  if (!log) return {lines:[],truncated:false};
  const lines = log.data.toString('utf8').split('\n');
  if (log.truncated) lines.shift();
  return {lines,truncated:log.truncated};
}

async function dispatchIntervals(dir) {
  const {lines} = await logTail(dir,'part-dispatches.jsonl');
  const byPart = new Map();
  for (const line of lines) {
    let row;
    try { row = parseJsonWithBom(line); } catch { continue; }
    if (typeof row?.ts !== 'string' || typeof row.doneAt !== 'string' || typeof row.partId !== 'string') continue;
    const tsMs = Date.parse(row.ts), doneMs = Date.parse(row.doneAt);
    const elapsed = doneMs - tsMs;
    if (!Number.isFinite(elapsed) || elapsed <= 0 || elapsed > 4*60*60*1000) continue;
    const partId = text(row.partId);
    if (!byPart.has(partId)) byPart.set(partId,[]);
    byPart.get(partId).push({tsMs,doneMs,partId,role:text(row.role)});
  }
  for (const intervals of byPart.values()) intervals.sort((a,b)=>b.tsMs-a.tsMs);
  return byPart;
}

async function progress(dir) {
  const events = new Map(), rounds = new Map();
  const {lines,truncated} = await logTail(dir,'progress.jsonl');
  let partialRun;
  for (const line of lines) {
    let row;
    try { row = parseJsonWithBom(line); } catch { continue; }
    const run = text(row?.run);
    if (!run) continue;
    if (truncated) partialRun ??= run;
    // Turns without a selected asset count too. Don't invent an ordinal for a partial run.
    const round = (rounds.get(run) || 0) + 1;
    rounds.set(run,round);
    if (!uuid(row.id)) continue;
    const event = {run,round:run === partialRun ? null : round,action:text(row.action)};
    events.set(row.id,event);
    events.set(`${row.id}:${run}`,event);
  }
  return events;
}

function findings(review, report, kind) {
  const geometry = kind === 'geometry', key = geometry ? 'review_edge_pct' : 'color_outlier_pct';
  let rows = review?.[kind];
  if (!Array.isArray(rows)) {
    // Same thresholds and one view per mesh as inspectParts in scripts/blender-agent.mjs.
    rows = list(report?.views).filter(r=>geometry ? r?.edge_px >= 60 && r.review_edge_pct >= 30 :
      r?.interior_px >= 256 && r.color_outlier_pct >= 15);
    const sort = geometry ? 'review_edge_px' : key;
    rows.sort((a,b)=>b[sort]-a[sort]);
  }
  const result = [], seen = new Set();
  for (const r of rows) {
    if (!r || seen.has(r.id ?? r.name) || !Number.isFinite(r[key]) || !views.includes(r.view) ||
        list(r.bbox).length !== 4 || !r.bbox.every(Number.isFinite)) continue;
    seen.add(r.id ?? r.name);
    result.push({name:text(r.name),view:r.view,bbox:r.bbox,[key]:r[key]});
    if (result.length === 6) break;
  }
  return result;
}

async function imageNames(dir) {
  const names = new Set();
  for (const prefix of ['', 'geometry/']) {
    const folder = path.join(dir,prefix);
    if (prefix && !await directory(folder)) continue;
    const entries = await fs.opendir(folder).catch(()=>null);
    if (!entries) continue;
    for await (const entry of entries) {
      const name = prefix + entry.name;
      if (!entry.isFile() || !images.includes(name)) continue;
      const stat = await fs.lstat(path.join(dir,name)).catch(()=>null);
      // Skip empty/partial renders without loading image bytes during polling.
      if (stat?.isFile() && stat.nlink === 1 && stat.size >= 33 && stat.size <= (referenceNames.includes(name) ? 64 : 16)*MB) names.add(name);
    }
  }
  return images.filter(name=>names.has(name));
}

async function validImageFile(file, limit = 16 * MB) {
  const stat = await fs.lstat(file).catch(() => null);
  return Boolean(stat?.isFile() && stat.nlink === 1 && stat.size >= 33 && stat.size <= limit);
}

async function readLatestWorkspacePolicy(dir) {
  let latest = null;
  let latestMtime = -1;
  async function scanFolder(folder, expectedRun = '') {
    if (!await directory(folder)) return;
    const entries = await fs.opendir(folder).catch(() => null);
    if (!entries) return;
    for await (const entry of entries) {
      if (entry.isFile() && !entry.isSymbolicLink() && /^quality-[0-9a-f-]{36}\.json$/i.test(entry.name)) {
        if (expectedRun && entry.name.toLowerCase() !== `quality-${expectedRun.toLowerCase()}.json`) continue;
        const {value, mtime} = await json(folder, entry.name, 16 * 1024);
        if (value && mtime && mtime.getTime() > latestMtime) {
          try {
            latest = modelSettings(value);
            latestMtime = mtime.getTime();
          } catch { /* ignore invalid policy file */ }
        }
      } else if (folder === dir && entry.isDirectory() && !entry.isSymbolicLink()) {
        const mBranch = /^refine-([0-9a-f-]{36})$/i.exec(entry.name);
        if (mBranch) await scanFolder(path.join(dir, entry.name), mBranch[1]);
      }
    }
  }
  await scanFolder(dir);
  return latest;
}

async function readStepRunPolicy(rootDir, runId) {
  if (!uuid(runId)) return null;
  for (const folder of [path.join(rootDir, `refine-${runId}`), rootDir]) {
    if (!await directory(folder)) continue;
    const {value} = await json(folder, `quality-${runId}.json`, 16 * 1024);
    if (value) {
      try { return modelSettings(value); } catch { /* ignore */ }
    }
  }
  return null;
}

async function details(dir, step, livePolicy = null, qualityCache = null) {
  const rootDir = path.dirname(dir);
  const {value:report} = await json(dir,'part_review.json',4*MB);
  const parts = step.bom?.length ? step.bom : list(report?.parts).slice(0,128).map(p=>({
    name:text(p?.name),triangles:number(p?.triangles),
    ...(Number.isSafeInteger(p?.faces) && p.faces >= 0 && {faces:p.faces}),
    ...(Number.isFinite(p?.quad_pct) && p.quad_pct >= 0 && p.quad_pct <= 100 && {quadPct:p.quad_pct}),
    ...(Number.isSafeInteger(p?.ngon_faces) && p.ngon_faces >= 0 && {ngonFaces:p.ngon_faces}),
  }));
  const {review,bom,mirroredFrom,auditRequired,qualityProtocol,preview,rawQuality,rawReceipt,hasRawMirror,flatExtrusionVeto,referenceHullVeto,qualityParent,...base} = step;
  if (mirroredFrom) base.mirroredFrom = mirroredFrom;
  if (topologies.includes(rawReceipt?.topology)) base.topology = rawReceipt.topology;
  let stats = normalizeTopologyStats(rawReceipt?.topologyStats);
  if (!stats && (meshStages.includes(step.stage) || step.stage === 'inspect')) {
    const geometry = path.join(dir,'geometry');
    if (await directory(geometry)) stats = normalizeTopologyStats((await json(geometry,'scene_bounds.json')).value);
  }
  if (stats) base.topologyStats = stats;
  const stepImages = await imageNames(dir);
  if (['clay','coloring','material','assembly','final'].includes(step.stage)) {
    const ownAudit = (await json(rootDir,`audit-${step.id}.json`,64*1024)).value;
    if (ownAudit?.id===step.id && uuid(ownAudit.bestId)) {
      base.audit = {
        bestId:ownAudit.bestId,rolledBack:ownAudit.rolledBack===true,rotate:ownAudit.rotate===true,
        ...(typeof ownAudit.qualitySource === 'string' ? {qualitySource:text(ownAudit.qualitySource)} : {}),
        ...(typeof ownAudit.proofVerified === 'boolean' ? {proofVerified:ownAudit.proofVerified} : {}),
        ...(Number.isFinite(ownAudit.agentScore) ? {agentScore:ownAudit.agentScore} : {}),
        ...(Number.isFinite(ownAudit.fusedScore) ? {fusedScore:ownAudit.fusedScore} : {}),
        ...(ownAudit.rubric && typeof ownAudit.rubric === 'object'
          ? {rubric:Object.fromEntries(Object.entries(ownAudit.rubric).filter(([,v])=>Number.isFinite(v)).slice(0,4))}
          : {}),
        ...(typeof ownAudit.waiverApplied === 'boolean' ? {waiverApplied:ownAudit.waiverApplied} : {}),
        ...(typeof ownAudit.hardVeto === 'boolean' ? {hardVeto:ownAudit.hardVeto} : {}),
        ...(Array.isArray(ownAudit.vetoReasons) && ownAudit.vetoReasons.length ? {vetoReasons:ownAudit.vetoReasons.slice(0,6).map(text)} : {}),
        ...(Number.isFinite(ownAudit.shapeScore) ? {shapeScore:ownAudit.shapeScore} : {}),
        ...(typeof ownAudit.shapePass === 'boolean' ? {shapePass:ownAudit.shapePass} : {}),
        ...(Number.isFinite(ownAudit.postDemotionScore) ? {postDemotionScore:ownAudit.postDemotionScore} : {}),
        critique:text(ownAudit.critique),
      };
    }
    // REG-P2-02, REG-P2-03, REG-P2-04 & REG-P2-08: run resolveQuality() unconditionally on ALL model/assembly/final steps
    // using the un-sanitized rawReceipt so legacy records without a quality block still undergo structural validation.
    if (['clay','coloring','material','assembly','final'].includes(step.stage)) {
      const stageForCfg = ['clay','coloring','material'].includes(step.stage) ? step.stage : null;
      const runPolicy = !livePolicy && step.run ? await readStepRunPolicy(rootDir, step.run) : null;
      const effSettings = livePolicy || runPolicy || (stageForCfg && base.quality?.target != null
        ? {[stageForCfg + 'Threshold']: base.quality.target}
        : undefined);
      const qualityInput = rawReceipt
        ? (qualityParent ? {...rawReceipt, parent: qualityParent} : rawReceipt)
        : {
            id: step.id, stage: step.stage, partId: step.partId,
            parent: qualityParent || step.parent, parents: step.parents,
            score: step.score, quality: rawQuality || base.quality,
            flatExtrusionVeto, referenceHullVeto, mirroredFrom,
            auditRequired, qualityProtocol, preview,
          };
      let q = null;
      try {
        q = await resolveQuality(rootDir, qualityInput, effSettings, new Set(), qualityCache);
        if (q?.corruptAudit && ['invalid_assembly_components','invalid_final_source'].includes(q.vetoReasons?.[0])) {
          const {checkHybridSource} = await import('./server-blender-agent.mjs');
          const hybrid = await checkHybridSource(rootDir,qualityInput,effSettings,q.vetoReasons[0]);
          if (hybrid && !hybrid.issue) q = null;
        }
      } catch {
        q = {
          stage: step.stage,
          target: base.quality?.target ?? 90,
          qualitySource: 'corrupt_record',
          effectiveScore: null,
          passed: false,
          hardVeto: true,
          corruptAudit: true,
          vetoReasons: ['corrupt_receipt'],
        };
      }
      if (q) {
        const score = !q.missingRequiredAudit && Number.isFinite(q.effectiveScore) ? q.effectiveScore : null;
        if (score !== null) {
          if (step.score != null && score !== step.score) base.scriptScore = step.score;
          base.score = score;
        } else if (q.hardVeto || q.missingRequiredAudit) {
          if (step.score != null) base.scriptScore = step.score;
          base.score = null;
        }
        if (base.quality && ['clay','coloring','material'].includes(step.stage)) {
          base.quality = {
            ...base.quality,
            target: q.target,
            passed: q.passed,
            bestScore: score,
            _resolvedQuality: q,
            ...(q.qualitySource === 'dual_track' || q.qualitySource === 'inherited_mirror' ? {
              qualitySource: q.qualitySource,
              ...(q.agentScore != null ? {agentScore: q.agentScore} : {}),
              ...(q.fusedScore != null ? {fusedScore: q.fusedScore} : {}),
              waiverApplied: Boolean(q.waiverApplied),
            } : {}),
          };
        }
        if (base.audit) {
          base.audit.hardVeto = Boolean(q.hardVeto);
          base.audit.waiverApplied = Boolean(q.waiverApplied);
          if (q.vetoReasons?.length) base.audit.vetoReasons = q.vetoReasons.slice(0, 6).map(text);
          else delete base.audit.vetoReasons;
        } else if (q.hardVeto || q.missingRequiredAudit) {
          base.audit = {
            hardVeto: Boolean(q.hardVeto),
            vetoReasons: list(q.vetoReasons).slice(0, 6).map(text),
            critique: '',
          };
        }
      }
    }
    if (!stepImages.includes('critic_sheet.png') && await validImageFile(path.join(rootDir, `critic-${step.id}.png`))) {
      stepImages.push('critic_sheet.png');
    }
  }
  if (['part_views','whole_views'].includes(step.stage)) {
    const gatesRoot = path.join(rootDir,'view-gates');
    const gateDir = path.join(gatesRoot,step.id);
    if (await directory(gatesRoot) && await directory(gateDir)) {
      const {value:gate} = await json(gateDir,'view_gate.json',64*1024);
      if (gate && typeof gate === 'object') {
        base.viewGate = {
          trustedGeometryViews:list(gate.trusted_geometry_views).slice(0,8).map(text),
          trustedProjectionViews:list(gate.trusted_projection_views).slice(0,8).map(text),
          closureErrorPct:number(gate.closure_error_pct),
          geometryCeiling:number(gate.geometry_ceiling),
          needsViewRepair:gate.needs_view_repair===true,
        };
      }
      const rulersBundle = await verifyGateRulersBundle(gateDir, gate);
      const rulersUsable = rulersBundle.usable;
      if (rulersUsable) {
        const rulers = rulersBundle.rulers;
        if (rulers?.ok && Array.isArray(rulers.dimensions)) {
          base.metricRulers = {
            dimensions:list(rulers.dimensions).slice(0,3).map(number),
            scaleSource:text(rulers.scale_source),
            originMode:text(rulers.origin_mode),
            registrationMode:text(rulers.registration_mode),
            multiAxisCarved:rulers.hull_stats?.multi_axis_carved===true,
          };
        }
      }
      for (const extra of ['view_gate_board.png', ...(rulersUsable ? ['rulers.png'] : [])]) {
        if (!stepImages.includes(extra) && await validImageFile(path.join(gateDir,extra))) stepImages.push(extra);
      }
    }
  }
  return {...base,parts,geometry:findings(review,report,'geometry'),color:findings(review,report,'color'),
    images:images.filter(name=>stepImages.includes(name))};
}

// Older projects only have a loose refs.json. Expose just existing local PNGs
// as a read-only reference set, not as an invented build or generation step.
async function looseViews(dir) {
  const {value:refs} = await json(dir,'refs.json');
  const files = new Map();
  for (const angle of views.filter(v=>v!=='iso')) {
    const raw=refs?.[angle];
    if (typeof raw !== 'string' || !/^[^\\/:\x00-\x1f]+\.png$/i.test(raw)) continue;
    const file=path.join(dir,raw);
    const stat=await fs.lstat(file).catch(()=>null);
    if (stat?.isFile() && stat.nlink===1 && stat.size>=33 && stat.size<=16*MB) files.set(`ref_${angle}.png`,file);
  }
  return files;
}

// Only the progress graph can show a rejected draft as read-only evidence.
// Neither path creates a binding or changes the strategy in the live ledger.
async function isTraceRejection(dir,s,h,r) {
  if (h.stage==='clay' && h.hardVeto && !s.bindingProofs?.[h.id]) {
    assertLocalClaySource(s,h,r);
    const q=await stageAuditStatus(dir,r,s.settings,s.policyDigest);
    guard(q.localClayVeto,'AUDIT_INVALID');
    return true;
  }
  try {
    assertBindingProof(s,h);
    return false;
  } catch (error) {
    if (error.code!=='LINEAGE_INVALID') throw error;
  }
  // A strategy change takes effect before the retry produces a new head.
  // Replay the previous attempt's proof with its original job and pinned audit.
  const pin=s.auditRefs?.[h.id];
  guard(!h.passed && s.audits[h.id]==='failed' && pin && s.bindingProofs?.[h.id] &&
    ['clay','coloring','material'].includes(h.stage) && h.stage===r.stage && h.partId===r.partId &&
    !r.mirroredFrom && h.digest===digest(r) && s.inputDigest===s.observedDigest,'LINEAGE_INVALID');
  const jobs=Object.values(s.operations??{}).filter(op=>op.closed && op.epoch<=s.epoch && op.headIds?.includes(h.id))
    .flatMap(op=>(op.jobs??[]).filter(j=>j.epoch===op.epoch && j.headId===h.id && j.stage===h.stage && j.partId===h.partId));
  const job=jobs.find(j=>j.kind==='produce' && j.status==='succeeded' && j.jobId===r.createdBy &&
    j.sourceId===r.parent && (j.viewId??j.sourceId)===r.viewId);
  const audit=jobs.find(j=>j.kind==='audit_only' && j.sourceId===h.id && j.status==='failed');
  guard(typeof job?.strategy==='string' && audit,'LINEAGE_INVALID');
  const key=bindingKey(h.partId,h.stage);
  assertBindingProof({...s,strategies:{...s.strategies,[key]:job.strategy}},h);
  const q=await stageAuditStatus(dir,r,s.settings,s.policyDigest,audit.gateDigest,pin);
  guard(!q.passed && q.auditRef===pin,'AUDIT_INVALID');
  return true;
}

export async function readReceiptIndex(dir,liveSettings=null,ctx) {
  return (await traceIndex(dir,liveSettings,false,ctx)).steps;
}
export function readAgentTrace(dir,liveSettings=null,ctx) { return traceIndex(dir,liveSettings,true,ctx); }
async function traceIndex(dir,liveSettings,windowed,ctx) {
  const state=ctx?.state;
  if (state) guard(path.resolve(dir)===path.resolve(ctx.dir) && path.basename(dir)===state.workspaceKey,'INPUT_CHANGED');
  if (!await directory(dir)) return {selectedId:'',steps:[]};
  const activePolicy = liveSettings ? modelSettings(liveSettings) : await readLatestWorkspacePolicy(dir);
  const {value:selected} = await json(dir,'selected.json');
  const rawSelectedId = state ? state.selected.root : uuid(selected?.id) ? selected.id : '';
  const rolledBack = await readRolledBackSet(dir).catch(() => null);
  const selectedRolledBack = rawSelectedId
    ? (rolledBack ? rolledBack.has(rawSelectedId) : await isRolledBackCheckpoint(dir, rawSelectedId))
    : false;
  const selectedId = selectedRolledBack ? '' : rawSelectedId;
  const [events,dispatches] = await Promise.all([progress(dir),dispatchIntervals(dir)]);
  const steps = [], warnings = [];
  const entries = await fs.opendir(dir).catch(()=>null);
  if (!entries) return {selectedId: '', steps};
  for await (const entry of entries) {
    const id = entry.name, inspection = INSPECTION.test(id);
    const h=state?.heads[id];
    if (state && !h) continue;
    // Export always requires the current proof, even for an unreadable receipt.
    const checkpoint=h && h.stage!=='bom';
    if (!windowed && checkpoint && boundHead(state,h.partId,h.stage)?.id===id) assertBindingProof(state,h);
    if (!entry.isDirectory() || (!uuid(id) && !inspection)) continue;
    if (rolledBack ? rolledBack.has(id) : await isRolledBackCheckpoint(dir, id)) continue;
    const folder = path.join(dir,id);
    if (!await directory(folder)) continue;
    // An inspection is evidence, never a checkpoint. Older inspections have no
    // metadata; never infer their source from today's selection or references.
    const {value,mtime} = await json(folder,inspection ? 'part_review.json' : 'receipt.json',inspection ? 4*MB : MB);
    if (inspection ? !Array.isArray(value?.parts) : value?.id !== id) {
      if (windowed && checkpoint && state.bindings[bindingKey(h.partId,h.stage)]===id)
        warnings.push({id,code:'RECEIPT_INVALID'});
      continue;
    }
    let rejected=false;
    if (windowed && checkpoint) {
      try {
        if (boundHead(state,h.partId,h.stage)?.id===id) rejected=await isTraceRejection(dir,state,h,value);
      } catch (error) {
        // Even well-formed JSON can fail canonicalization (e.g. unsafe integers).
        const code=error.code==='INVALID_REQUEST' ? 'RECEIPT_INVALID' : error.code;
        if (!['LINEAGE_INVALID','AUDIT_INVALID','RECEIPT_INVALID'].includes(code)) throw error;
        warnings.push({id,code});
        continue;
      }
    }
    let r = value;
    if (inspection) {
      const {value:meta} = await json(folder,'inspection.json');
      r = {stage:'inspect',parent:meta?.checkpointId,createdBy:meta?.run,partId:meta?.partId,partName:meta?.partName};
    }
    const creator = text(r.createdBy), p = r.projection;
    const event = events.get(creator ? `${id}:${creator}` : id);
    const createdAt = typeof r.createdAt === 'string' && Number.isFinite(Date.parse(r.createdAt)) ?
      new Date(r.createdAt).toISOString() : mtime.toISOString();
    const bom = list(r.parts || r.components).slice(0,64).map(p=>({id:text(p?.partId || p?.id),name:text(p?.partName || p?.name),description:text(p?.description),...(p?.surfaceType && {surfaceType:text(p.surfaceType)})}));
    steps.push({id,parent:uuid(r.parent) ? r.parent : null,parents:list(r.parents).filter(uuid).slice(0,65),stage:text(r.stage),createdAt,
      ...(r.surfaceType && {surfaceType:text(r.surfaceType)}),
      ...(r.tripoModelId && {tripoModelId:text(r.tripoModelId)}),
      partId:text(r.partId),partName:text(r.partName),viewId:uuid(r.viewId) ? r.viewId : null,
      mirroredFrom:uuid(r.mirroredFrom) ? r.mirroredFrom : null,
      hasRawMirror:r.mirroredFrom !== undefined && r.mirroredFrom !== null && r.mirroredFrom !== '',
      rawReceipt:!inspection ? r : null,
      auditRequired:r.auditRequired===true,
      qualityProtocol:number(r.qualityProtocol),
      preview:r.preview===true,
      flatExtrusionVeto:r.flatExtrusionVeto===true || r.quality?.flatExtrusionVeto===true,
      referenceHullVeto:r.referenceHullVeto===true || r.quality?.referenceHullVeto===true,
      rawQuality:r.quality && typeof r.quality === 'object' ? r.quality : undefined,
      summary:text(r.summary),bom,readOnly:rejected || inspection || tripoStages.includes(r.stage) || r.stage==='final' || r.stage==='lowpoly' || Boolean(uuid(r.mirroredFrom)),
      inspectionId:r.stage==='final' && INSPECTION.test(r.inspectionId||'') ? r.inspectionId : undefined,
      quality:r.quality && ['clay','coloring','material'].includes(r.stage) ? {
        target:number(r.quality.target),attempt:number(r.quality.attempt),limit:number(r.quality.limit),
        passed:r.quality.passed===true,bestScore:number(r.quality.bestScore)} : undefined,
      faces:number(r.faces),score:number(r.score),missing:number(r.missing),warnings:list(r.warnings).slice(0,12).map(text),
      run:creator || event?.run || '',round:event?.round ?? null,action:event?.action || '',review:r.review,
      projection:p && Number.isFinite(p.covered_texels) ? {covered_texels:p.covered_texels,
        projected_texels:number(p.projected_texels),objects:list(p.objects).slice(0,128).map(text),
        ...(Number.isFinite(p.transferred_texels) ? {transferred_texels: p.transferred_texels} : {}),
        ...(Array.isArray(p.synthesized_views) && p.synthesized_views.length ? {synthesized_views: p.synthesized_views.slice(0, 8).map(text)} : {})} : null,
      sha256:text(r.sha256)});
  }
  steps.sort((a,b)=>a.createdAt.localeCompare(b.createdAt) || a.id.localeCompare(b.id));
  const runKey = s => JSON.stringify([s.run || s.id,s.stage,s.partId || '']);
  const runAttempts = new Map();
  for (const s of steps) {
    if (!s.quality) continue;
    const key = runKey(s);
    runAttempts.set(key,(runAttempts.get(key) || 0) + 1);
  }
  // Bound each stage independently: many clay revisions must not evict the BOM or sibling parts.
  const groupOf = s => JSON.stringify([s.stage,s.partId]);
  const selectedStep = steps.find(s=>s.id===selectedId);
  const counts = new Map(selectedStep ? [[groupOf(selectedStep),1]] : []);
  const retained = [];
  for (let i=steps.length-1; i>=0; i--) {
    const s = steps[i], group=groupOf(s);
    if (s===selectedStep) { retained.push(s); continue; }
    const count=counts.get(group)||0;
    if (windowed && (count >= MAX_STEPS || retained.length >= 512)) continue;
    counts.set(group,count+1);
    retained.push(s);
  }
  steps.length=0;
  steps.push(...retained.reverse());
  // Active time excludes pauses, including the tail of a draining operation.
  // Count production and any subsequent reviews against the exact version.
  const durations=new Map();
  if (windowed && state) for (const op of Object.values(state.operations ?? {})) {
    for (const job of op.jobs ?? []) if (job.headId && Number.isFinite(job.durationMs))
      durations.set(job.headId,(durations.get(job.headId) ?? 0)+job.durationMs);
  }
  for (const step of steps) {
    const duration = durations.get(step.id) ?? step.rawReceipt?.durationMs;
    if (Number.isFinite(duration) && duration >= 0) {
      step.durationMs = Math.round(duration);
    } else {
      const stepMs = Date.parse(step.createdAt);
      const match = dispatches.get(step.partId)?.find(d=>d.tsMs <= stepMs && stepMs <= d.doneMs + 5000);
      if (match) step.durationMs = Math.round(match.doneMs - match.tsMs);
    }
    if (!step.inspectionId) continue;
    const linked=steps.find(s=>s.id===step.inspectionId && s.stage==='inspect' && s.parent===step.parent);
    if (linked) { step.qualityParent = step.parent; step.parent=linked.id; step.parents=[linked.id]; }
  }
  // Expand only the retained versions, serially so large review reports don't pile up.
  // Share a single per-request quality cache so ancestor receipts and FBX hashes are read at most once (REG-P2-14).
  const qualityCache = createQualityCache();
  for (const [i,step] of steps.entries()) {
    // A later change to the canvas threshold cannot approve a failed review.
    const failed=windowed && state?.audits?.[step.id]==='failed';
    const row=await details(path.join(dir,step.id),step,failed ? state.settings : activePolicy,qualityCache);
    if (failed && row.quality) {
      row.quality.passed=false;
      if (row.quality._resolvedQuality?.passed)
        row.quality._resolvedQuality={...row.quality._resolvedQuality,passed:false};
    }
    steps[i]=row;
  }
  // Recompute cumulative per-(run, stage, partId) bestScore from authoritative resolved quality (P2-02)
  // so invalidated post-demotion builds never display a stale pre-audit receipt bestScore.
  const runBests = new Map();
  for (const s of steps) {
    if (!s.quality?._resolvedQuality) continue;
    const rq = s.quality._resolvedQuality;
    delete s.quality._resolvedQuality;
    const key = runKey(s);
    // compareQuality can rank a pending script score above an audited score below target.
    if (!rq.missingRequiredAudit) {
      const cand = {id: s.id, score: s.score, scriptScore: s.scriptScore ?? s.score, resolvedQuality: rq};
      const prev = runBests.get(key);
      if (!prev || compareQuality(cand, prev) > 0) runBests.set(key, cand);
    }
    if (!s.run) continue;
    const bestScore = runBests.get(key)?.resolvedQuality.effectiveScore;
    s.quality.bestScore = Number.isFinite(bestScore) ? bestScore : null;
  }
  for (const s of steps) {
    if (!s.quality) continue;
    const key = runKey(s);
    s.quality.runAttempts = runAttempts.get(key);
    s.quality.bestId = runBests.get(key)?.id ?? null;
  }
  if (!steps.some(s=>s.stage==='whole_views')) {
    const loose = await looseViews(dir);
    if (loose.size) steps.unshift({id:'legacy-refs',stage:'whole_views',legacy:true,readOnly:true,images:[...loose.keys()],parents:[],parts:[]});
  }
  return {selectedId: selectedStep ? selectedId : '', steps,...(warnings.length && {warnings})};
}

// Fetch a local-only mesh on demand. Never expose build.py, .blend or arbitrary
// receipt paths; open only verified mesh/texture basenames in this checkpoint.
export async function readAgentTraceModel(dir,id) {
  if (!uuid(id) || !await directory(dir)) throw Error('Invalid checkpoint');
  if (await isRolledBackCheckpoint(dir, id)) throw Error('Missing checkpoint');
  const folder = path.join(dir,id);
  if (!await directory(folder)) throw Error('Missing checkpoint');
  const {value:record} = await json(folder,'receipt.json');
  if (record?.id !== id || !meshStages.includes(record.stage)) throw Error('Not a mesh checkpoint');
  const entries = Object.create(null);
  let remaining = 384*MB;
  async function add(file,name,digest) {
    const {data} = await readFile(file,remaining);
    if (!digest || createHash('sha256').update(data).digest('hex') !== digest) throw Error('Checkpoint changed');
    remaining -= data.length;
    entries[name] = data;
  }
  await add(path.join(folder,'model.fbx'),'model.fbx',record.sha256);
  checkFBX(entries['model.fbx']);
  for (const [name,digest] of Object.entries(record.resources || {})) {
    if (!/^[^\\/:\x00-\x1f]+\.(png|jpe?g|webp|tga)$/i.test(name) || /^render_/.test(name)) continue;
    const fbm = path.join(folder,'model.fbm');
    const rootFile = path.join(folder,name);
    if (name.startsWith('T_') && await fs.lstat(rootFile).catch(()=>null)) await add(rootFile,name,digest);
    else if (await directory(fbm)) await add(path.join(fbm,name),name,digest);
    else throw Error('Checkpoint texture missing');
  }
  return zipStoreBytes(entries);
}

export async function readAgentTraceImage(dir,id,name) {
  if (id==='legacy-refs' && await directory(dir)) {
    const file=(await looseViews(dir)).get(name);
    if (file) {
      const {data}=await readFile(file,16*MB);
      if (data.subarray(0,16).equals(Buffer.from('89504e470d0a1a0a0000000d49484452','hex'))) return data;
    }
    throw Error('Trace image unavailable');
  }
  try {
    if (typeof id === 'string' && (uuid(id) || INSPECTION.test(id)) && images.includes(name) &&
        await directory(dir) && !(await isRolledBackCheckpoint(dir, id)) &&
        await directory(path.join(dir,id)) &&
        (!name.startsWith('geometry/') || await directory(path.join(dir,id,'geometry')))) {
      const limit = referenceNames.includes(name) ? 64*MB : 16*MB;
      const gateRootOk = uuid(id) && await directory(path.join(dir,'view-gates'));
      const gateDir = gateRootOk ? path.join(dir,'view-gates',id) : '';
      const hasGateDir = gateDir ? await directory(gateDir) : false;
      const gateRulersFile = hasGateDir ? path.join(gateDir, 'rulers.png') : '';
      let isViewStageCheckpoint = false;
      if (uuid(id) && name === 'rulers.png') {
        const recStage = (await json(path.join(dir, id), 'receipt.json', MB)).value?.stage;
        isViewStageCheckpoint = recStage === 'part_views' || recStage === 'whole_views';
        if (isViewStageCheckpoint || hasGateDir) {
          if (!hasGateDir) throw Error('Trace image unavailable');
          const preGateBundle = await verifyGateRulersBundle(gateDir);
          if (!preGateBundle.usable) throw Error('Trace image unavailable');
        }
      }
      // For gate-backed view checkpoints (`part_views` / `whole_views` or `hasGateDir`), serve ONLY the
      // digest-verified `gateRulersFile`, never an unverified `<checkpoint>/rulers.png`; mesh checkpoints
      // (`!isViewStageCheckpoint && !hasGateDir`) serve their independent `<checkpoint>/rulers.png` snapshot (`Round 52 P2-03`)!
      const candidates = (name === 'rulers.png' && (isViewStageCheckpoint || hasGateDir))
        ? [gateRulersFile]
        : [path.join(dir, id, name)];
      if (uuid(id) && name === 'critic_sheet.png') candidates.push(path.join(dir,`critic-${id}.png`));
      if (uuid(id) && name === 'view_gate_board.png' && hasGateDir) {
        candidates.push(path.join(gateDir, name));
      }
      for (const candidate of candidates) {
        try {
          const {data} = await readFile(candidate, limit);
          if (data.length >= 33 && data.subarray(0,16).equals(Buffer.from('89504e470d0a1a0a0000000d49484452','hex'))) {
            if (gateRulersFile && candidate === gateRulersFile) {
              const postBundle = await verifyGateRulersBundle(gateDir);
              if (!postBundle.usable) throw Error('Trace image unavailable');
              const expectedPngHash = (postBundle.rulers?.rulers_png_sha256 || '').toLowerCase();
              if (!/^[a-f0-9]{64}$/.test(expectedPngHash) ||
                  createHash('sha256').update(data).digest('hex') !== expectedPngHash) {
                throw Error('Trace image unavailable');
              }
            }
            return data;
          }
        } catch { /* try next candidate */ }
      }
    }
  } catch { /* don't leak local paths through filesystem errors */ }
  throw Error('Trace image unavailable');
}
